"""Local fixture using only descriptors returned by os.openpty()."""

import os
from pathlib import Path
import select
import subprocess
import time
import tty


def expect(child, message):
    expected = (message + "\n").encode("ascii")
    deadline = time.monotonic() + 5
    result = bytearray()
    while len(result) < len(expected):
        remaining = max(0, deadline - time.monotonic())
        if not select.select([child.stdout], [], [], remaining)[0]:
            raise TimeoutError(f"expected {message}")
        byte = os.read(child.stdout.fileno(), 1)
        if not byte:
            break
        result.extend(byte)
    if result != expected:
        raise AssertionError(f"expected {expected!r}, got {result!r}")


def write_sample(fd, sample):
    if os.write(fd, sample) != len(sample):
        raise AssertionError("short fixture write")


def check():
    descriptors = set()

    def pair():
        master, slave = os.openpty()
        descriptors.update((master, slave))
        tty.setraw(slave)
        return master, slave

    def close(fd):
        descriptors.remove(fd)
        os.close(fd)

    try:
        first_master, first_slave = pair()
        second_master, second_slave = pair()
        runner = Path(__file__).with_name("serial-instrument.mjs")
        with subprocess.Popen(
            ["node", str(runner), str(first_slave), str(second_slave)],
            pass_fds=(first_slave, second_slave),
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            bufsize=0,
        ) as child:
            try:
                close(first_slave)
                close(second_slave)
                expect(child, "first-ready")
                write_sample(first_master, b'{"milliunits":1234,"unit":"volt"}\n')
                expect(child, "first-reading")
                write_sample(first_master, b'{"milliunits":')
                expect(child, "partial-reading")
                close(first_master)
                expect(child, "second-pending")
                write_sample(second_master, b'{"milliunits":555,"unit":"volt"}\n')
                expect(child, "pending-reading")
                child.stdin.write(b"approve\n")
                child.stdin.close()
                expect(child, "second-approved")
                write_sample(second_master, b'999,"unit":"volt"}\n')
                expect(child, "stale-tail")
                write_sample(second_master, b'{"milliunits":-2345,"unit":"volt"}\n')
                expect(child, "second-reading")
                close(second_master)
                expect(child, "disconnected")
                if child.wait(timeout=5) != 0:
                    raise AssertionError("serial fixture failed")
            finally:
                if child.poll() is None:
                    child.kill()
    finally:
        for fd in descriptors:
            os.close(fd)


if __name__ == "__main__":
    check()
    print("Synthetic PTY disconnect and replug passed")
