"""Linux guest and trusted-file guards for the presentation coordinator."""

import os
from pathlib import Path
import re
import socket
import stat
import sys

from protocol import DIGEST, MAX_FRAME, ORDER, records, require, verify_payload


UID = 1000


def guard_environment():
    require(sys.platform == "linux" and stat.S_ISREG(Path("/.dockerenv").lstat().st_mode))
    require(not {"DISPLAY", "WAYLAND_DISPLAY", "WAYLAND_SOCKET", "XAUTHORITY"} & os.environ.keys())
    with open("/proc/self/status", encoding="ascii") as source:
        fields = dict(line.split(":", 1) for line in source if ":" in line)
    require(fields["Uid"].split() == ["1000"] * 4)
    for key in ("CapInh", "CapPrm", "CapEff", "CapBnd", "CapAmb"):
        require(re.fullmatch("0+", fields[key].strip()))
    require(fields["NoNewPrivs"].strip() == "1")
    require([name for _, name in socket.if_nameindex()] == ["lo"])


def canonical(raw):
    path = Path(raw)
    require(path.is_absolute() and str(path) == raw and ".." not in path.parts)
    return path


def directories(path):
    """Walk only the supplied path, opening each component without symlink following."""
    flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
    fd = os.open("/", flags)
    try:
        private = False
        for segment in path.parts[1:]:
            next_fd = os.open(segment, flags, dir_fd=fd)
            os.close(fd)
            fd = next_fd
            entry = os.fstat(fd)
            mode = stat.S_IMODE(entry.st_mode)
            require(entry.st_uid in (0, UID))
            require(not mode & 0o022 or (entry.st_uid == 0 and mode & stat.S_ISVTX))
            private |= entry.st_uid == UID and mode == 0o700
        require(private)
        return fd
    except BaseException:
        os.close(fd)
        raise


def read_file(directory, name, max_size):
    with open_entry(directory, name) as entry:
        entry_stat = os.fstat(entry.fileno())
        require(entry_stat.st_uid == UID and stat.S_IMODE(entry_stat.st_mode) == 0o600)
        require(entry_stat.st_nlink == 1 and 1 <= entry_stat.st_size <= max_size)
        raw = entry.read(max_size + 1)
        require(len(raw) == entry_stat.st_size)
        require(os.fstat(entry.fileno()).st_ctime_ns == entry_stat.st_ctime_ns)
        return raw


def open_entry(directory, name):
    # O_PATH lets us reject devices, FIFOs and symlinks before opening for reads.
    fd = os.open(name, os.O_PATH | os.O_NOFOLLOW, dir_fd=directory)
    try:
        require(stat.S_ISREG(os.fstat(fd).st_mode))
        return open(f"/proc/self/fd/{fd}", "rb")
    finally:
        os.close(fd)


def corpus(raw_path, expected_digest):
    require(expected_digest == DIGEST)
    directory = directories(canonical(raw_path))
    try:
        info = os.fstat(directory)
        require(info.st_uid == UID and stat.S_IMODE(info.st_mode) == 0o700 and info.st_nlink == 2)
        names = [f"g{g}-{side}.h264" for g, side in ORDER]
        expected = {"index.json", *names}
        check_entries(directory, expected)
        frames = records(read_file(directory, "index.json", 4096))
        for name, frame in zip(names, frames, strict=True):
            verify_payload(read_file(directory, name, MAX_FRAME), frame)
        check_entries(directory, expected)
        require(os.fstat(directory).st_ctime_ns == info.st_ctime_ns)
        return frames
    finally:
        os.close(directory)


def check_entries(directory, expected):
    with os.scandir(directory) as entries:
        seen = set()
        for entry in entries:
            require(entry.name in expected)
            seen.add(entry.name)
    require(seen == expected)


def executable(raw_path):
    path = canonical(raw_path)
    require(path.parent.name == "deps" and path.parent.parent.name in ("debug", "release"))
    require(re.fullmatch(r"restricted_session-[0-9a-f]{16}", path.name))
    directory = directories(path.parent)
    try:
        with open_entry(directory, path.name) as entry:
            info = os.fstat(entry.fileno())
            mode = stat.S_IMODE(info.st_mode)
            require(info.st_uid in (0, UID) and not mode & 0o7022)
            require(mode & 0o111 and entry.read(4) == b"\x7fELF")
    finally:
        os.close(directory)
    return str(path)
