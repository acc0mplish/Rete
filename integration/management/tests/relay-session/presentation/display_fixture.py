"""Validate the fixed corpus before passing any frame to the decoder."""

import hashlib
import json
import os
from pathlib import Path
import stat
import subprocess

CORPUS_SHA256 = "f987f9424e793168ab51742934da9cb6f81068fa52c35d9f4935034000d003f2"
ORDER = tuple((generation, side) for generation in range(1, 5) for side in (64, 256))
PROCESS_ENV = {"PATH": "/usr/bin", "LC_ALL": "C"}


def require(condition, message):
    if not condition:
        raise RuntimeError(message)


def read_index(directory):
    fd = os.open("index.json", os.O_PATH | os.O_NOFOLLOW, dir_fd=directory)
    try:
        info = os.fstat(fd)
        require(
            stat.S_ISREG(info.st_mode) and stat.S_IMODE(info.st_mode) == 0o600
            and info.st_uid == 1000 and info.st_nlink == 1 and 1 <= info.st_size <= 4096,
            "invalid private corpus index",
        )
        with open(f"/proc/self/fd/{fd}", "rb") as index:
            raw = index.read(4097)
        require(len(raw) == info.st_size and os.fstat(fd).st_ctime_ns == info.st_ctime_ns,
                "private corpus index changed")
        return raw
    finally:
        os.close(fd)


def trusted_frames():
    require(os.environ.get("RETE_SESSION_CORPUS_SHA256") == CORPUS_SHA256,
            "untrusted corpus selection")
    source = os.environ["RETE_SESSION_CORPUS"]
    path = Path(source)
    require(path.is_absolute() and str(path.resolve(strict=True)) == source,
            "invalid corpus directory")
    directory = os.open(path, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        info = os.fstat(directory)
        require(stat.S_IMODE(info.st_mode) == 0o700 and info.st_uid == 1000
                and info.st_nlink == 2, "invalid private corpus directory")
        index = read_index(directory)
    finally:
        os.close(directory)
    require(hashlib.sha256(index).hexdigest() == CORPUS_SHA256, "untrusted corpus index")
    frames = json.loads(index)["frames"]
    require(tuple((frame["generation"], frame["side"]) for frame in frames) == ORDER,
            "invalid fixed corpus order")
    return {(frame["generation"], frame["side"]): (frame["bytes"], frame["sha256"])
            for frame in frames}


def quadrant_point(quadrant, side):
    return (side // 4 + (quadrant % 2) * (side // 2),
            side // 4 + (quadrant // 2) * (side // 2))


def decode(payload, expected, generation, side):
    length, digest = expected
    require(type(payload) is bytes and 1 <= len(payload) <= 30000
            and len(payload) == length and hashlib.sha256(payload).hexdigest() == digest,
            "untrusted presentation payload")
    result = subprocess.run(
        ["/usr/bin/ffmpeg", "-hide_banner", "-loglevel", "error", "-nostdin", "-xerror",
         "-protocol_whitelist", "pipe", "-threads", "1", "-f", "h264", "-i", "pipe:0",
         "-frames:v", "1", "-c:v", "rawvideo", "-threads", "1", "-pix_fmt", "yuv420p",
         "-f", "rawvideo", "pipe:1"],
        input=payload, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
        cwd="/", env=PROCESS_ENV, timeout=5, check=False,
    )
    area = side * side
    require(result.returncode == 0 and len(result.stdout) == area * 3 // 2,
            "fixed frame decoding failed")
    luma = result.stdout[:area]
    half = side // 2
    rows = [bytes([235 if quadrant == generation - 1 else 16]) * half
            for quadrant in range(4)]
    require(luma == (rows[0] + rows[1]) * half + (rows[2] + rows[3]) * half,
            "decoded quadrant pixels differ")
    return luma
