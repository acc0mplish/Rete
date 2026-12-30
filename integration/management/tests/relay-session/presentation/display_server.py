"""Start and authenticate one private Xvfb in the offline Docker guest."""

from contextlib import ExitStack, contextmanager
import errno
import os
from pathlib import Path
import signal
import socket
import stat
import struct
import subprocess
import sys
import tempfile
import time

from display_fixture import PROCESS_ENV, require

DISPLAY_NUMBER = b"97"
DISPLAY_NAME = ":97"
SOCKET_DIR = Path("/tmp/.X11-unix")
SOCKET_PATH = SOCKET_DIR / "X97"
LOCK_PATH = Path("/tmp/.X97-lock")
AUTH_NAME = b"MIT-MAGIC-COOKIE-1"


@contextmanager
def deadline(seconds):
    def expire(_signal, _frame):
        raise TimeoutError("presentation deadline exceeded")

    handler = signal.signal(signal.SIGALRM, expire)
    try:
        signal.setitimer(signal.ITIMER_REAL, seconds)
        yield
    finally:
        signal.setitimer(signal.ITIMER_REAL, 0)
        signal.signal(signal.SIGALRM, handler)


def require_guest():
    require(sys.platform == "linux" and os.getresuid() == (1000, 1000, 1000)
            and stat.S_ISREG(Path("/.dockerenv").lstat().st_mode), "offline Docker guest required")
    require(not {"DISPLAY", "WAYLAND_DISPLAY", "WAYLAND_SOCKET", "XAUTHORITY"} & os.environ.keys(),
            "inherited display configuration")
    status = dict(line.split(":", 1) for line in Path("/proc/self/status").read_text().splitlines())
    require(status["Uid"].split() == ["1000"] * 4 and status["NoNewPrivs"].strip() == "1"
            and all(int(status["Cap" + cap], 16) == 0
                    for cap in ("Inh", "Prm", "Eff", "Bnd", "Amb")),
            "unsafe guest privileges")
    require({name for _, name in socket.if_nameindex()} == {"lo"}, "non-loopback interface")
    if os.path.lexists(SOCKET_DIR):
        info = SOCKET_DIR.lstat()
        require(stat.S_ISDIR(info.st_mode) and not any(SOCKET_DIR.iterdir()),
                "existing X socket directory entries")
    require(not os.path.lexists(LOCK_PATH), "existing private display lock")
    for line in Path("/proc/self/net/unix").read_text().splitlines()[1:]:
        fields = line.split(maxsplit=7)
        require(len(fields) < 8 or ".X11-unix/" not in fields[7], "existing X socket")


def write_authority(path, cookie):
    fields = (b"", DISPLAY_NUMBER, AUTH_NAME, cookie)
    record = struct.pack("!H", 65535)  # FamilyWild, scoped to this private authority file.
    record += b"".join(struct.pack("!H", len(field)) + field for field in fields)
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
    try:
        require(stat.S_IMODE(os.fstat(fd).st_mode) == 0o600,
                "invalid private authority mode")
        require(os.write(fd, record) == len(record), "short authority write")
    finally:
        os.close(fd)


def check_identity(path, fd, pid):
    info = path.lstat()
    pinned = os.fstat(fd)
    require(os.path.samestat(info, pinned) and info.st_uid == 1000 and info.st_nlink == 1,
            "private display path changed")
    if path == LOCK_PATH:
        require(stat.S_ISREG(info.st_mode) and info.st_size <= 32
                and os.pread(fd, 33, 0).strip() == str(pid).encode(), "wrong X lock owner")
    else:
        require(stat.S_ISSOCK(info.st_mode), "invalid private X socket")


def remove_residual(path, fd, server):
    require(server.returncode is not None, "private X server not reaped")
    try:
        check_identity(path, fd, server.pid)
    except FileNotFoundError:
        return
    path.unlink()


def pin_path(stack, path, flags, server):
    fd = os.open(path, flags | os.O_NOFOLLOW)
    stack.callback(os.close, fd)
    check_identity(path, fd, server.pid)
    return fd


def connect_channel(stack, server, lock, sock, until):
    with ExitStack() as attempt:
        channel = attempt.enter_context(socket.socket(socket.AF_UNIX, socket.SOCK_STREAM))
        remaining = until - time.monotonic()
        if remaining <= 0:
            raise RuntimeError("private X server startup timed out")
        channel.settimeout(min(1, remaining))
        try:
            channel.connect(str(SOCKET_PATH))
        except OSError as error:
            if error.errno != errno.ECONNREFUSED:
                raise
            return None
        peer = channel.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, 12)
        pid, uid, _ = struct.unpack("3i", peer)
        require(pid == server.pid and uid == 1000, "wrong private X peer")
        check_identity(SOCKET_PATH, sock, pid)
        check_identity(LOCK_PATH, lock, pid)
        require(server.poll() is None, "private X server exited")
        require(time.monotonic() < until, "private X server startup timed out")
        channel.setblocking(True)
        stack.enter_context(attempt.pop_all())
        stack.callback(remove_residual, SOCKET_PATH, sock, server)
        return channel


def private_channel(stack, server):
    until = time.monotonic() + 5
    lock = sock = None
    while time.monotonic() < until:
        require(server.poll() is None, "private X server exited")
        if lock is None and os.path.lexists(LOCK_PATH):
            lock = pin_path(stack, LOCK_PATH, os.O_RDONLY | os.O_NONBLOCK, server)
            stack.callback(remove_residual, LOCK_PATH, lock, server)
        if lock is not None:
            check_identity(LOCK_PATH, lock, server.pid)
            if sock is None and os.path.lexists(SOCKET_PATH):
                sock = pin_path(stack, SOCKET_PATH, os.O_PATH, server)
            if sock is not None:
                check_identity(SOCKET_PATH, sock, server.pid)
                channel = connect_channel(stack, server, lock, sock, until)
                if channel is not None:
                    return channel
                require(server.poll() is None, "private X server exited")
                check_identity(LOCK_PATH, lock, server.pid)
                check_identity(SOCKET_PATH, sock, server.pid)
        time.sleep(max(0, min(0.02, until - time.monotonic())))
    raise RuntimeError("private X server startup timed out")


def stop_server(server):
    require(server.poll() is None, "private X server disappeared")
    try:
        # The unreaped child owns this PID. Do not suppress a failed signal.
        os.kill(server.pid, signal.SIGTERM)
        status = server.wait(timeout=1)
    except BaseException:
        if server.poll() is None:
            server.kill()
            server.wait(timeout=1)
        raise
    require(status == 0, "abnormal private X shutdown")


@contextmanager
def private_server():
    with ExitStack() as stack:
        directory = stack.enter_context(tempfile.TemporaryDirectory(prefix="rete-x11-", dir="/tmp"))
        authority = Path(directory) / "authority"
        cookie = os.urandom(16)
        write_authority(authority, cookie)
        server = subprocess.Popen(
            ["/usr/bin/Xvfb", DISPLAY_NAME, "-screen", "0", "272x272x24",
             "-nolisten", "tcp", "-noreset", "-auth", str(authority)],
            stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
            cwd=directory, env=PROCESS_ENV,
        )
        try:
            channel = private_channel(stack, server)
            yield server, channel, cookie
        finally:
            stop_server(server)


def authenticated_display(channel, cookie):
    from Xlib import display
    from Xlib.support import connect

    get_socket, get_auth = connect.get_socket, connect.get_auth
    try:
        connect.get_socket = lambda *_: channel
        connect.get_auth = lambda *_: (AUTH_NAME, cookie)
        return display.Display(DISPLAY_NAME)
    finally:
        connect.get_socket, connect.get_auth = get_socket, get_auth
