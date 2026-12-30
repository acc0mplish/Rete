"""Run the restricted session presentation proof inside the disposable Linux lab."""

from contextlib import contextmanager, redirect_stderr, redirect_stdout
import json
import os
import selectors
import signal
import socket
import subprocess
import sys
from time import monotonic

sys.dont_write_bytecode = True

from display_server import deadline
from protocol import DIGEST, ORDER, UDP, present_round, report, require
from protocol_files import corpus, executable, guard_environment
from recovery_report import recovery_report


TRIAL_SECONDS = 125
ROUND_SECONDS = 12
OUTPUT_LIMIT = 65536
MODE = "isolated-v1"
RECOVERY_FLAG = "--recovery"


class Exchange:
    def __init__(self, channel, child, selector):
        self.channel = channel
        self.child = child
        self.selector = selector
        self.output = {child.stdout: bytearray(), child.stderr: bytearray()}
        for pipe in self.output:
            os.set_blocking(pipe.fileno(), False)
            selector.register(pipe, selectors.EVENT_READ)
        self.until = monotonic() + ROUND_SECONDS

    def collect(self, events):
        for key, _ in events:
            pipe = key.fileobj
            if pipe is self.channel:
                continue
            buffer = self.output[pipe]
            data = os.read(pipe.fileno(), min(4096, OUTPUT_LIMIT + 1 - len(buffer)))
            if data:
                buffer.extend(data)
                require(len(buffer) <= OUTPUT_LIMIT)
            else:
                self.selector.unregister(pipe)

    def events(self):
        remaining = self.until - monotonic()
        require(remaining > 0)
        ready = self.selector.select(remaining)
        require(ready)
        self.collect(ready)
        return ready

    def read(self, size):
        data = bytearray()
        self.selector.register(self.channel, selectors.EVENT_READ)
        try:
            while len(data) < size:
                ready = self.events()
                if any(key.fileobj is self.channel for key, _ in ready):
                    chunk = self.channel.recv(size - len(data))
                    require(chunk)
                    data.extend(chunk)
        finally:
            self.selector.unregister(self.channel)
        return bytes(data)

    def expect_ack_wait(self):
        require(monotonic() < self.until and self.child.poll() is None)
        try:
            self.channel.recv(1, socket.MSG_PEEK | socket.MSG_DONTWAIT)
        except BlockingIOError:
            return
        raise ValueError("unexpected byte or completion before acknowledgment")

    def ack(self, header, operation, *args):
        self.expect_ack_wait()
        with deadline_remaining(self.until):
            operation(*args)
        self.expect_ack_wait()
        require(self.channel.send(header, socket.MSG_DONTWAIT) == len(header))

    def finish(self):
        self.until = monotonic() + ROUND_SECONDS
        self.selector.register(self.channel, selectors.EVENT_READ)
        while self.selector.get_map():
            ready = self.events()
            if any(key.fileobj is self.channel for key, _ in ready):
                require(self.channel.recv(1) == b"")
                self.selector.unregister(self.channel)
        require(self.child.wait(timeout=max(0, self.until - monotonic())) == 0)
        return self.output[self.child.stdout], self.output[self.child.stderr]


@contextmanager
def deadline_remaining(until):
    remaining = until - monotonic()
    require(remaining > 0)
    previous, _ = signal.getitimer(signal.ITIMER_REAL)
    outer_end = monotonic() + previous
    try:
        signal.setitimer(signal.ITIMER_REAL, min(previous, remaining))
        yield
    finally:
        # An expired outer deadline must still interrupt subsequent work.
        signal.setitimer(signal.ITIMER_REAL, max(0.000001, outer_end - monotonic()))


def require_waitable_children():
    require(signal.getsignal(signal.SIGCHLD) == signal.SIG_DFL)


def child_report(path, carrier, corpus_path, frames, private_view, recovery=False):
    require(type(recovery) is bool)
    require_waitable_children()
    child_env = {
        "RETE_SESSION_LAB": carrier,
        "RETE_SESSION_CORPUS": corpus_path,
        "RETE_SESSION_CORPUS_SHA256": DIGEST,
        "RETE_SESSION_PRESENTATION": MODE,
    }
    name = f"restricted_recovery_{carrier}" if recovery else f"restricted_{carrier}"
    args = [path, "--ignored", "--exact", name, "--nocapture"]
    if recovery:
        rounds = tuple(zip(ORDER[2:4], frames[2:4], strict=True))
    else:
        rounds = tuple(zip(ORDER, frames, strict=True))
    with (private_view(recovery=True) if recovery else private_view()) as view:
        parent, endpoint = socket.socketpair(socket.AF_UNIX, socket.SOCK_STREAM)
        with parent, endpoint:
            child = subprocess.Popen(
                args, stdin=endpoint, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                env=child_env, close_fds=True, cwd="/",
            )
            try:
                endpoint.close()
                with deadline(TRIAL_SECONDS), selectors.DefaultSelector() as selector:
                    exchange = Exchange(parent, child, selector)
                    for (g, side), frame in rounds:
                        exchange.until = monotonic() + ROUND_SECONDS
                        present_round(exchange.read, exchange.ack, view, g, side, frame)
                    stdout, stderr = exchange.finish()
            finally:
                try:
                    if child.poll() is None:
                        child.kill()
                        child.wait(timeout=2)
                finally:
                    try:
                        child.stdout.close()
                    finally:
                        child.stderr.close()
    if recovery:
        return recovery_report(stdout, stderr, carrier, frames)
    return report(stdout, stderr, carrier, frames)


def run(args):
    require(len(args) in (1, 2))
    recovery = len(args) == 2
    if recovery:
        require(args[1] == RECOVERY_FLAG)
    require(os.environ.get("RETE_SESSION_PRESENTATION", "") in ("", MODE))
    guard_environment()
    carrier = os.environ["RETE_SESSION_LAB"]
    require(carrier in UDP)
    corpus_path = os.environ["RETE_SESSION_CORPUS"]
    frames = corpus(corpus_path, os.environ["RETE_SESSION_CORPUS_SHA256"])
    path = executable(args[0])
    from display import private_view

    return child_report(path, carrier, corpus_path, frames, private_view, recovery)


def main():
    try:
        require_waitable_children()
        # Only this dedicated coordinator owns the children. Reinstall the
        # default action to clear SA_NOCLDWAIT, invisible to getsignal().
        signal.signal(signal.SIGCHLD, signal.SIG_DFL)
        with open(os.devnull, "w", encoding="utf-8") as discard:
            with redirect_stdout(discard), redirect_stderr(discard):
                result = run(sys.argv[1:])
        print(json.dumps(result, separators=(",", ":"), allow_nan=False))
    except (Exception, KeyboardInterrupt):
        print("restricted session presentation failed", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
