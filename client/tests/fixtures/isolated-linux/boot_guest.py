"""Boot the fixed fixture on an emulated ARM64 machine."""

import os
import selectors
import socket
import subprocess
import time

READY = b"RETE_USB_READY"
SUCCESS = b"RETE_FIXTURE_SUCCESS"
VOLTAGE = b'{"milliunits":1234,"unit":"volt"}\n{"milliunits":2345,"unit":"volt"}\n'
PANIC = b"kernel panic"
PEN_PASS = b"RETE_PRD664_PEN_V1_PASS_65_FRAMES"
USB_PASS = b"RETE_USB_PASS"
FAILURE_MARKERS = {
    b"RETE_FIXTURE_FAILED",
    b"RETE_PEN_V1_FAIL preflight", b"RETE_PEN_V1_FAIL evdev",
    b"Fixture guest guard failed", b"Fixture tty identity check failed",
    b"Fixture tty setup failed", b"Fixture serial samples rejected",
}


def read_console(process, endpoint, deadline):
    console = bytearray()
    pending = bytearray()
    ready = passed = success = 0
    expected_pass = PEN_PASS if endpoint is None else USB_PASS
    failures = set()
    with selectors.DefaultSelector() as selector:
        selector.register(process.stdout, selectors.EVENT_READ)
        while True:
            remaining = deadline - time.monotonic()
            if remaining <= 0 or not selector.select(remaining):
                raise RuntimeError(f"guest boot timed out; markers={sorted(failures)!r}")
            chunk = os.read(process.stdout.fileno(), 4096)
            if not chunk:
                break
            console.extend(chunk)
            if len(console) > 1024 * 1024:
                raise RuntimeError("guest console exceeded its limit")
            pending.extend(chunk)
            while (newline := pending.find(b"\n")) >= 0:
                line = bytes(pending[:newline]).rstrip(b"\r")
                del pending[:newline + 1]
                if line == READY:
                    if endpoint is None or ready or success:
                        raise RuntimeError("unexpected USB readiness")
                    ready += 1
                    endpoint.settimeout(max(0, deadline - time.monotonic()))
                    endpoint.sendall(VOLTAGE)
                elif line in (PEN_PASS, USB_PASS):
                    if line != expected_pass or passed or success or (endpoint is not None and not ready):
                        raise RuntimeError("unexpected verifier success marker")
                    passed += 1
                elif line == SUCCESS:
                    if passed != 1:
                        raise RuntimeError(f"guest succeeded without verifier pass; markers={sorted(failures)!r}")
                    success += 1
                elif line in FAILURE_MARKERS:
                    failures.add(line)
    status = process.wait(timeout=max(0, deadline - time.monotonic()))
    panic = PANIC in console.lower()
    if status or success != 1 or failures or panic:
        raise RuntimeError(
            f"guest failed (exit={status}, ready={ready}, pass={passed}, "
            f"success={success}, panic={panic}); markers={sorted(failures)!r}"
        )


def boot_guest(root, mode, env):
    if mode not in ("pen", "usb"):
        raise ValueError("invalid fixture mode")
    args = [
        "qemu-system-aarch64", "-machine", "virt", "-accel", "tcg",
        "-cpu", "cortex-a72", "-m", "512M", "-nodefaults", "-no-user-config",
        "-display", "none", "-monitor", "none", "-serial", "stdio", "-no-reboot",
        "-nic", "none", "-kernel", "Image", "-initrd", "initramfs",
        "-append", f"console=ttyAMA0 panic=-1 quiet rete_fixture={mode}-v1",
    ]
    if mode == "pen":
        run_qemu(args, root, env, None, None)
        return
    host, guest = socket.socketpair()
    with host, guest:
        args.extend([
            "-device", "qemu-xhci", "-chardev", f"socket,id=inst,fd={guest.fileno()}",
            "-device", "usb-serial,chardev=inst,serial=RETE-FIXTURE-665",
        ])
        run_qemu(args, root, env, host, guest)


def run_qemu(args, root, env, host, guest):
    fds = () if guest is None else (guest.fileno(),)
    with subprocess.Popen(
        args, cwd=root, env=env, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT, pass_fds=fds,
    ) as process:
        if guest is not None:
            guest.close()
        try:
            read_console(process, host, time.monotonic() + 120)
        finally:
            if process.poll() is None:
                process.kill()
