"""Build and run the local synthetic pen, pen-draw, or USB guest."""

import hashlib
import io
import os
from pathlib import Path
import re
import stat
import subprocess
import sys
import tarfile
import tempfile

sys.dont_write_bytecode = True
from boot_guest import PASS_MARKERS, boot_guest, validate_payload

HERE = Path(os.path.abspath(__file__)).parent
CLIENT = HERE.parents[2]
IMAGE = "rete-isolated-guest:local-679"
ARTIFACTS = {"Image": 96 << 20, "initramfs": 32 << 20, "artifacts.sha256": 1024}
PEN_LIBS = (
    "stylus", "stylus-channel", "stylus-session", "stylus-receiver",
    "stylus-application", "stylus-cursor",
)
USB_LIBS = ("serial-instrument-session", "usb-passthrough", "usb-preview-policy")

def digest(data):
    return hashlib.sha256(data).hexdigest()

def input_bytes(path, limit, root=None):
    for parent in reversed(path.parents):
        info = parent.lstat()
        if not stat.S_ISDIR(info.st_mode):
            raise ValueError(f"invalid directory: {parent}")
        if root is not None and parent.is_relative_to(root):
            if stat.S_IMODE(info.st_mode) != 0o700 or info.st_uid != os.getuid():
                raise ValueError(f"invalid private directory: {parent}")
    with os.fdopen(os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), "rb") as stream:
        info = os.fstat(stream.fileno())
        mode = stat.S_IMODE(info.st_mode)
        allowed = (0o600,) if root is not None else (0o400, 0o444, 0o600, 0o644, 0o700, 0o755)
        if not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid() or mode not in allowed:
            raise ValueError(f"invalid fixture file: {path}")
        data = stream.read(limit + 1)
        if not 0 < len(data) <= limit:
            raise ValueError(f"invalid fixture size: {path}")
    return data

def put(root, path, data):
    path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    with os.fdopen(os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600), "wb") as stream:
        stream.write(data)
    if digest(input_bytes(path, len(data), root)) != digest(data):
        raise ValueError(f"snapshot hash mismatch: {path.name}")

def fixture_inputs(root, mode, env):
    if mode not in PASS_MARKERS:
        raise ValueError("invalid fixture mode")
    fixture, generator, sources, libs = (
        ("pen-vm", "pressure-stream.mjs", ("pen-guest.c", "pen-reader.h"), PEN_LIBS)
        if mode != "usb" else ("serial-vm", "sample.mjs", ("serial-guest.c",), USB_LIBS)
    )
    if mode == "pen-draw":
        sources += ("pen-draw-child.h", "draw-input.c", "draw-surface.h")
    relative = Path("tests/fixtures") / fixture
    inputs = {name: input_bytes(CLIENT / relative / name, 128 << 10) for name in sources}
    paths = [relative / generator, *(Path(f"src/lib/{lib}.ts") for lib in libs)]
    for path in paths:
        put(root, root / path, input_bytes(CLIENT / path, 128 << 10))
    samples = subprocess.run(
        ["node", "--experimental-strip-types", str(relative / generator), "--synthetic"],
        cwd=root, env=env, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
        check=True, timeout=15,
    ).stdout
    if mode != "usb":
        rows = [b"rete-pen-v1"]
        for index in range(65):
            tilt = min(index, 63) - 32
            pressure = 0 if index == 64 else index + 1
            rows.append(f"16 32 {pressure} {tilt} {-tilt} {int(index < 64)}".encode("ascii"))
        if samples != b"\n".join(rows) + b"\n":
            raise ValueError("unexpected synthetic pen trace")
        inputs["pen.trace"] = samples
    payload = samples if mode == "usb" else None
    validate_payload(mode, payload)
    inputs["build-initramfs.sh"] = input_bytes(HERE / "build-initramfs.sh", 32 << 10)
    if mode == "pen-draw":
        inputs["build-drawing.sh"] = input_bytes(HERE / "build-drawing.sh", 32 << 10)
    return inputs, payload

def checksum_list(inputs):
    return "".join(f"{digest(data)}  {name}\n" for name, data in inputs.items()).encode("ascii")

def docker_environment(env):
    endpoint = os.environ.get("DOCKER_HOST")
    if endpoint is None:
        return env
    scheme, _, address = endpoint.partition("://")
    path = Path(address)
    if scheme != "unix" or not path.is_absolute() or address != str(path) or ".." in path.parts:
        raise ValueError("DOCKER_HOST must name an absolute local UNIX socket")
    try:
        if any(not stat.S_ISDIR(parent.lstat().st_mode) for parent in reversed(path.parents)):
            raise ValueError("Docker socket path contains a non-directory or symlink")
        info = path.lstat()
    except OSError:
        raise ValueError("Docker socket path is inaccessible") from None
    if not stat.S_ISSOCK(info.st_mode) or info.st_uid != os.getuid():
        raise ValueError("Docker socket must be owned by the current user")
    return {**env, "DOCKER_HOST": endpoint}

def build_guest(root, mode, inputs, env):
    image_tag = "rete-pen-drawing:local-864" if mode == "pen-draw" else IMAGE
    docker_config = root / "docker-config"
    docker_config.mkdir(mode=0o700)
    docker = ["docker", "--config", str(docker_config)]
    env = docker_environment(env)
    image = subprocess.check_output(
        [*docker, "image", "inspect", "--format", "{{.Id}}", image_tag],
        cwd=root, env=env, stdin=subprocess.DEVNULL, timeout=15,
    ).strip().decode("ascii")
    if not re.fullmatch(r"sha256:[0-9a-f]{64}", image):
        raise ValueError("Docker did not return one local image ID")
    payload = io.BytesIO()
    with tarfile.open(fileobj=payload, mode="w") as archive:
        for name, data in {**inputs, "inputs.sha256": checksum_list(inputs)}.items():
            entry = tarfile.TarInfo(name)
            entry.mode, entry.size = 0o600, len(data)
            archive.addfile(entry, io.BytesIO(data))
    command = [
        *docker, "run", "--rm", "-i", "--pull", "never", "--platform", "linux/arm64",
        "--user", "1000:1000", "--network", "none", "--read-only", "--cap-drop", "ALL",
        "--security-opt", "no-new-privileges",
        "--tmpfs", "/work:rw,nosuid,nodev,noexec,uid=1000,gid=1000,mode=0700,size=512m",
        "--workdir", "/work", "--entrypoint", "/bin/sh", image, "-ec",
        'umask 077; export TMPDIR=/work; tar -xf -; /bin/sh build-initramfs.sh "$1"',
        "fixture-build", mode,
    ]
    with tempfile.TemporaryFile(dir=root) as output:
        subprocess.run(
            command, cwd=root, env=env, input=payload.getvalue(), stdout=output,
            timeout=180, check=True,
        )
        if output.tell() > sum(ARTIFACTS.values()) + (64 << 10):
            raise ValueError("guest build archive exceeds its limit")
        output.seek(0)
        unpack_guest(output, root)

def unpack_guest(output, root):
    artifacts = {}
    with tarfile.open(fileobj=output, mode="r:") as archive:
        for entry in archive:
            if (entry.name not in ARTIFACTS or entry.name in artifacts or
                    entry.type != tarfile.REGTYPE or not 0 < entry.size <= ARTIFACTS[entry.name] or
                    entry.mode != 0o644):
                raise ValueError("unexpected guest build archive member")
            with archive.extractfile(entry) as stream:
                artifacts[entry.name] = stream.read()
    if artifacts.keys() != ARTIFACTS.keys():
        raise ValueError("incomplete guest build archive")
    checksums = artifacts.pop("artifacts.sha256")
    ordered = {name: artifacts[name] for name in ("Image", "initramfs")}
    if checksums != checksum_list(ordered):
        raise ValueError("guest build artifact hash mismatch")
    for name, data in ordered.items():
        put(root, root / name, data)


def main():
    if len(sys.argv) != 2 or sys.argv[1] not in PASS_MARKERS:
        print("usage: python3 verify_guest.py {pen|pen-draw|usb}", file=sys.stderr)
        return 2
    mode = sys.argv[1]
    os.umask(0o077)
    try:
        tmpdir = os.environ.get("TMPDIR")
        parent = Path(tempfile.gettempdir() if tmpdir is None else tmpdir)
        if not parent.is_absolute():
            raise ValueError("TMPDIR must be absolute")
        parent = parent.resolve(strict=True)
        if not parent.is_dir():
            raise ValueError("temporary workspace parent must be a directory")
        with tempfile.TemporaryDirectory(prefix="rete-guest-", dir=parent) as path:
            root = Path(path)
            info = root.lstat()
            if not stat.S_ISDIR(info.st_mode) or stat.S_IMODE(info.st_mode) != 0o700 or info.st_uid != os.getuid():
                raise ValueError("invalid private workspace")
            env = {"PATH": os.environ["PATH"], "HOME": path, "TMPDIR": path, "LC_ALL": "C"}
            inputs, payload = fixture_inputs(root, mode, env)
            build_guest(root, mode, inputs, env)
            boot_guest(root, mode, env, payload)
        print(f"{mode} guest passed")
        return 0
    except (OSError, ValueError, RuntimeError, subprocess.SubprocessError, tarfile.TarError) as error:
        print(f"{mode} guest failed: {error}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())
