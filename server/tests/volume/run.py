"""Run the synthetic volume fixture against a pinned local image and binary."""

from functools import partial
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import re
import secrets
import stat
import subprocess
import sys

PHASES = ("seed", "migrate", "reopen", "restore", "verify")
spec = importlib.util.spec_from_file_location("volume_lifecycle", Path(__file__).with_name("lifecycle.py"))
lifecycle = importlib.util.module_from_spec(spec)
spec.loader.exec_module(lifecycle)
LABEL, HEX = lifecycle.LABEL, lifecycle.HEX
RunError, checked = lifecycle.RunError, lifecycle.checked
CLI_ENV = {"PATH": "/usr/local/bin:/opt/homebrew/bin:" + os.defpath}
FAILURES = (OSError, ValueError, subprocess.SubprocessError, KeyboardInterrupt)

def docker(*args, env=CLI_ENV, timeout=15):
    return subprocess.run(("docker", *args), env=env, stdin=subprocess.DEVNULL,
                          stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=timeout)

def docker_host():
    host = os.environ.get("DOCKER_HOST")
    if host is None:
        env = CLI_ENV | {key: os.environ[key] for key in ("HOME", "DOCKER_CONFIG", "DOCKER_CONTEXT")
                         if key in os.environ}
        result = docker("context", "inspect", "--format", '{{(index .Endpoints "docker").Host}}', env=env)
        if result.returncode or not result.stdout.endswith(b"\n"):
            raise RunError
        host = os.fsdecode(result.stdout[:-1])
    elif os.environ.get("DOCKER_CONTEXT"):
        raise RunError
    if not re.fullmatch(r'unix:///(?!/)[^:;%?#\\\s\x00-\x1f\x7f]+', host):
        raise RunError
    info = Path(host[len("unix://"):]).lstat()
    if not stat.S_ISSOCK(info.st_mode) or info.st_uid not in (os.geteuid(), 0):
        raise RunError
    return host

def arguments(argv):
    options = dict(zip(argv[::2], argv[1::2]))
    if len(argv) != 6 or options.keys() != {"--image", "--binary", "--sha256"}:
        raise RunError
    image, binary, digest = (options[key] for key in ("--image", "--binary", "--sha256"))
    if not re.fullmatch("sha256:" + HEX, image) or not re.fullmatch(HEX, digest):
        raise RunError
    if not Path(binary).is_absolute() or any(c in binary for c in ',"\r\n\x00'):
        raise RunError
    return image, Path(binary), digest

def file_identity(info):
    return (info.st_dev, info.st_ino, info.st_mode, info.st_uid, info.st_gid,
            info.st_size, info.st_mtime_ns, info.st_ctime_ns)

def approved_binary(path, digest):
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    with os.fdopen(fd, "rb") as binary:
        info = os.fstat(binary.fileno())
        if not stat.S_ISREG(info.st_mode) or not info.st_mode & 0o111:
            raise RunError
        header = binary.read(64)
        if len(header) < 64 or header[:4] != b"\x7fELF":
            raise RunError
        byte_order = {1: "little", 2: "big"}.get(header[5])
        if not byte_order or int.from_bytes(header[16:18], byte_order) not in (2, 3):
            raise RunError
        checksum = hashlib.sha256(header)
        for chunk in iter(lambda: binary.read(1024 * 1024), b""):
            checksum.update(chunk)
        identity = file_identity(info)
        if checksum.hexdigest() != digest or identity != file_identity(path.lstat()):
            raise RunError
    return identity

def run_phase(docker, phase, token, guardian, volume, image, binary, fixture, digest, binary_info):
    if file_identity(binary.lstat()) != binary_info:
        raise RunError
    binds = {"/mnt/rete-server": str(binary), "/mnt/fixture.py": str(fixture)}
    with lifecycle.created(docker, image, token, phase, guardian, binds, digest) as container:
        if container.volume() != volume or guardian.volume() != volume:
            raise RunError
        result = docker("container", "start", "--attach", container.cid, timeout=120)
        if result.returncode or result.stdout != f"PASS {phase}\n".encode():
            raise RunError

def run(argv):
    if sys.flags.optimize:
        raise RunError
    image, binary, digest = arguments(argv)
    binary_info = approved_binary(binary, digest)
    fixture = Path(__file__).resolve().with_name("fixture.py")
    if not stat.S_ISREG(fixture.lstat().st_mode) or any(c in str(fixture) for c in ',"\r\n\x00'):
        raise RunError
    client = partial(docker, "--config", "/dev/null", "--host", docker_host())
    template = '[{{json .Id}},{{json .Os}},{{json (index .Config "Volumes")}}]'
    if json.loads(checked(client, "image", "inspect", "--format", template, image)) not in (
        [image, "linux", None], [image, "linux", {}],
    ):
        raise RunError
    token = secrets.token_hex(16)
    with lifecycle.created(client, image, token, "guardian") as guardian:
        volume = guardian.volume()
        for phase in PHASES:
            try:
                run_phase(client, phase, token, guardian, volume, image, binary, fixture, digest, binary_info)
            except (RunError, *FAILURES):
                print(f"FAIL {phase}", file=sys.stderr, flush=True)
                raise
            print(f"PASS {phase}", flush=True)

if __name__ == "__main__":
    try:
        run(sys.argv[1:])
    except (RunError, *FAILURES):
        sys.stderr.write("FAIL volume fixture\n")
        sys.exit(1)
