"""Fixed local codec probe for an operator-verified Colima Linux VM."""

import json
import os
import re
import stat
import subprocess
import sys
from pathlib import Path

SIZE = "320x240"
WIDTH, HEIGHT = 320, 240
FRAME_BYTES = WIDTH * HEIGHT * 3 // 2
FRAMES = b"".join(bytes([luma]) * (WIDTH * HEIGHT) + bytes([128]) * (FRAME_BYTES // 3)
                  for luma in (32, 96, 160))
TOOLS = {"PATH": "/usr/bin:/bin", "LC_ALL": "C"}
FFMPEG = ("ffmpeg", "-nostdin", "-hide_banner", "-loglevel", "info", "-xerror")
# Ordinary guest pseudo devices, serial terminals and guest disk nodes.
GUEST_NODE = re.compile(
    r"(?:null|zero|full|random|urandom|tty\d*|tty[AS]\d+|console|ptmx|kmsg|"
    r"pts/(?:ptmx|\d+)|loop(?:-control|\d+)|vd[a-z]+\d*|hvc\d+|rtc\d+|"
    r"fuse|net/tun|vsock|hpet|rtc|ptp\d+)"
)


def run(args, data=None):
    return subprocess.run(
        args, input=data if data is not None else b"", capture_output=True,
        check=True, timeout=30, env=TOOLS,
    )


def walk_error(error):
    raise error


DOCKER_NODE = {
    "null": (1, 3), "zero": (1, 5), "full": (1, 7), "random": (1, 8),
    "urandom": (1, 9), "tty": (5, 0), "ptmx": (5, 2), "pts/ptmx": (5, 2),
}
DOCKER_MOUNTS = {
    "/": "overlay", "/dev": "tmpfs", "/dev/pts": "devpts", "/dev/shm": "tmpfs",
    "/dev/mqueue": "mqueue", "/proc": "proc", "/sys": "sysfs",
    "/sys/fs/cgroup": "cgroup2", "/proc/bus": "proc", "/proc/fs": "proc",
    "/proc/irq": "proc", "/proc/sys": "proc", "/proc/sysrq-trigger": "proc",
    "/proc/acpi": "tmpfs", "/proc/scsi": "tmpfs", "/sys/firmware": "tmpfs",
    "/sys/devices/virtual/powercap": "tmpfs",
}
DOCKER_FILES = {"/etc/hosts", "/etc/hostname", "/etc/resolv.conf"}
MASKED_PROC = {"/proc/interrupts", "/proc/kcore", "/proc/keys", "/proc/latency_stats", "/proc/timer_list"}


def check_docker():
    if 0 in os.getresuid() or os.uname().machine != "aarch64":
        raise ValueError("Docker identity")
    interfaces = Path("/proc/net/dev").read_text().splitlines()[2:]
    if [line.split(":", 1)[0].strip() for line in interfaces] != ["lo"]:
        raise ValueError("Docker network")

    mounts = {}
    for line in Path("/proc/self/mountinfo").read_text().splitlines():
        before, after = line.split(" - ", 1)
        _, _, _, source_root, target, *_ = before.split()
        filesystem = after.split()[0]
        if target in mounts:
            raise ValueError("stacked Docker mount")
        mounts[target] = filesystem
        if filesystem == DOCKER_MOUNTS.get(target):
            if target in {"/dev", "/dev/pts", "/dev/shm", "/dev/mqueue"} and source_root != "/":
                raise ValueError("bound Docker device mount")
        elif target in DOCKER_FILES and stat.S_ISREG(os.lstat(target).st_mode):
            continue
        elif target in MASKED_PROC:
            node = os.lstat(target)
            if (not stat.S_ISCHR(node.st_mode) or node.st_rdev != os.makedev(1, 3)
                    or (target == "/proc/kcore" and (filesystem, source_root) != ("tmpfs", "/null"))):
                raise ValueError("unexpected Docker proc mount")
        else:
            raise ValueError("unexpected Docker mount")
    if any(mounts.get(path) != DOCKER_MOUNTS[path] for path in ("/", "/proc", "/dev", "/dev/pts")):
        raise ValueError("missing Docker namespace mounts")
    return "/proc/kcore" in mounts


def guest_kind():
    if (sys.platform != "linux" or len(sys.argv) != 1
            or os.environ.get("RETE_CODEC_COLIMA_GUEST") != "1"):
        raise ValueError("guest opt-in")
    kind = run(("systemd-detect-virt",)).stdout
    vm = run(("systemd-detect-virt", "--vm")).stdout
    if vm not in (b"apple\n", b"kvm\n", b"qemu\n") or kind not in (vm, b"docker\n"):
        raise ValueError("VM detection")
    docker = kind == b"docker\n"
    kcore_masked = False
    if docker:
        if vm != b"apple\n":
            raise ValueError("Docker requires Apple VM")
        kcore_masked = check_docker()
    for root, dirs, files in os.walk("/dev", onerror=walk_error):
        for name in dirs + files:
            path = os.path.join(root, name)
            relative = os.path.relpath(path, "/dev")
            if relative.split("/")[0] in {"dri", "v4l", "gpu", "vfio", "input", "snd", "bus"}:
                raise ValueError("device namespace")
            try:
                node = os.stat(path)
                mode = node.st_mode
            except FileNotFoundError:
                if not os.path.islink(path):
                    raise
                continue  # A dangling alias exposes no device.
            if docker and (stat.S_ISBLK(mode) or stat.S_ISCHR(mode)):
                device = (os.major(node.st_rdev), os.minor(node.st_rdev))
                if (relative == "core" and kcore_masked and stat.S_ISCHR(mode) and device == (1, 3)
                        and os.path.islink(path) and os.readlink(path) == "/proc/kcore"
                        and os.path.realpath(path) == "/proc/kcore"):
                    continue
                fd_alias = {"stdin": "0", "stdout": "1", "stderr": "2"}.get(relative)
                if fd_alias and os.path.islink(path) and os.readlink(path) == f"/proc/self/fd/{fd_alias}":
                    raise ValueError("Docker probe requires piped standard descriptors")
                expected = DOCKER_NODE.get(relative)
                if not stat.S_ISCHR(mode) or device != expected:
                    raise ValueError("unexpected Docker device node")
            if os.path.islink(path):
                target = os.path.realpath(path)
                if stat.S_ISDIR(mode) and not (relative == "fd" and os.readlink(path) == "/proc/self/fd"):
                    raise ValueError("device directory alias")
                if stat.S_ISBLK(mode) or stat.S_ISCHR(mode):
                    if GUEST_NODE.fullmatch(os.path.relpath(target, "/dev")):
                        continue
                    if relative in {"stdin", "stdout", "stderr"} and target.startswith("/dev/pts/"):
                        continue
                    raise ValueError("unexpected device alias")
            elif (stat.S_ISBLK(mode) or stat.S_ISCHR(mode)) and not GUEST_NODE.fullmatch(relative):
                raise ValueError("unexpected device node")
    vm_type = vm.decode("ascii").strip()
    if docker:
        return f"linux-vm {vm_type} colima-attested docker isolated-devices-nonroot-no-network"
    return f"linux-vm {vm_type} colima-attested guest-devices-only"


def observe(codec, encoder, decoder):
    stage = "encode"
    try:
        extra = ("-x265-params", "pools=none:info=0:log-level=error") if codec == "h265" else ()
        encoded = run((*FFMPEG, "-protocol_whitelist", "pipe", "-f", "rawvideo",
                       "-pixel_format", "yuv420p", "-video_size", SIZE, "-framerate", "30",
                       "-i", "pipe:0", "-map", "0:v:0", "-map_metadata", "-1",
                       "-frames:v", "3", "-c:v", encoder, "-threads", "1", "-g", "1",
                       *extra, "-f", decoder, "pipe:1"), FRAMES)
        mapping = f"Stream #0:0 -> #0:0 (rawvideo (native) -> {decoder} ({encoder}))"
        if not encoded.stdout or mapping.encode() not in encoded.stderr:
            raise ValueError("encoder mapping")

        stage = "inspect"
        inspection = run((
            "ffprobe", "-v", "error", "-protocol_whitelist", "pipe", "-show_streams",
            "-show_frames", "-show_entries",
            "stream=codec_name,width,height:frame=width,height", "-of", "json", "pipe:0",
        ), encoded.stdout)
        if inspection.stderr:
            raise ValueError("probe errors")
        probe = json.loads(inspection.stdout)
        dimensions = {"width": WIDTH, "height": HEIGHT}
        streams = probe["streams"]
        expected = {"codec_name": decoder, **dimensions}
        if (not isinstance(streams, list) or len(streams) != 1 or not isinstance(streams[0], dict)
                or {key: streams[0].get(key) for key in expected} != expected
                or len(probe["frames"]) != 3
                or any({key: frame.get(key) for key in dimensions} != dimensions
                       for frame in probe["frames"])):
            raise ValueError("decoded stream")

        stage = "decode"
        decoded = run((*FFMPEG, "-protocol_whitelist", "pipe", "-hwaccel", "none",
                       "-c:v", decoder, "-threads", "1", "-f", decoder, "-i", "pipe:0",
                       "-map", "0:v:0", "-c:v", "rawvideo", "-pix_fmt", "yuv420p",
                       "-fps_mode", "passthrough", "-f", "rawvideo", "pipe:1"), encoded.stdout)
        mapping = f"Stream #0:0 -> #0:0 ({decoder} (native) -> rawvideo (native))"
        if len(decoded.stdout) != 3 * FRAME_BYTES or mapping.encode() not in decoded.stderr:
            raise ValueError("decoder mapping or frame count")
    except (OSError, subprocess.SubprocessError, ValueError, KeyError, TypeError):
        return f"{codec} unavailable {stage}"
    return f"{codec} software {encoder} {decoder} {SIZE} 3"


def main():
    try:
        provenance = guest_kind()
    except (OSError, subprocess.SubprocessError, ValueError):
        print("Linux VM codec probe unavailable: guest checks failed", file=sys.stderr)
        return 2
    rows = [observe("h264", "libx264", "h264"), observe("h265", "libx265", "hevc")]
    print("rete-codec-linux-vm-v1", provenance,
          *rows, sep="\n")
    return 2 if any(" unavailable " in row for row in rows) else 0


if __name__ == "__main__":
    sys.exit(main())
