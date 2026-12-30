"""Boot the fixed fixture on an emulated ARM64 machine."""

import os
import selectors
import socket
import subprocess
import time

READY = b"RETE_USB_READY"
SUCCESS = b"RETE_FIXTURE_SUCCESS"
APPROVED_RECORDS = b'{"milliunits":1234,"unit":"volt"}\n{"milliunits":2345,"unit":"volt"}\n'
PANIC = b"kernel panic"
PEN_PASS = b"RETE_PRD664_PEN_V1_PASS_65_FRAMES"
DRAW_PASS = b"RETE_PEN_DRAW_V1_PASS_65_FRAMES"
USB_PASS = b"RETE_USB_PASS"
PASS_MARKERS = {"pen": PEN_PASS, "pen-draw": DRAW_PASS, "usb": USB_PASS}
FAILURE_MARKERS = {
    b"RETE_FIXTURE_FAILED",
    b"RETE_PEN_V1_FAIL preflight", b"RETE_PEN_V1_FAIL evdev",
    b"Fixture guest guard failed", b"Fixture tty identity check failed",
    b"Fixture tty setup failed", b"Fixture serial samples rejected",
}


def contains_protocol_record(line):
    return (
        b"RETE_FIXTURE_" in line
        or READY in line
        or any(marker in line for marker in PASS_MARKERS.values())
        or any(marker in line for marker in FAILURE_MARKERS)
    )


def validate_payload(mode, payload):
    if mode in ("pen", "pen-draw") and payload is None:
        return
    if mode != "usb" or type(payload) is not bytes or payload != APPROVED_RECORDS:
        raise ValueError("unexpected fixture transport payload")


def read_console(process, endpoint, deadline, payload, mode=None):
    if mode is None:
        mode = "pen" if endpoint is None else "usb"
    validate_payload(mode, payload)
    if (mode == "usb") != (endpoint is not None):
        raise ValueError("unexpected fixture transport endpoint")
    console = bytearray()
    pending = bytearray()
    ready = passed = success = 0
    expected_pass = PASS_MARKERS[mode]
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
                line = bytes(pending[:newline]).removesuffix(b"\r")
                del pending[:newline + 1]
                if line == READY:
                    if endpoint is None or ready or success or failures or PANIC in console.lower():
                        raise RuntimeError("unexpected USB readiness")
                    ready += 1
                    remaining = deadline - time.monotonic()
                    if remaining <= 0:
                        raise RuntimeError("guest boot timed out before USB send")
                    endpoint.settimeout(remaining)
                    endpoint.sendall(payload)
                elif line in PASS_MARKERS.values():
                    if line != expected_pass or passed or success or (endpoint is not None and not ready):
                        raise RuntimeError("unexpected verifier success marker")
                    passed += 1
                elif line == SUCCESS:
                    if passed != 1:
                        raise RuntimeError(f"guest succeeded without verifier pass; markers={sorted(failures)!r}")
                    success += 1
                elif line in FAILURE_MARKERS:
                    failures.add(line)
                elif contains_protocol_record(line):
                    raise RuntimeError("malformed guest protocol record")
    if contains_protocol_record(pending) or PANIC in pending.lower():
        raise RuntimeError("unterminated guest protocol record")
    status = process.wait(timeout=max(0, deadline - time.monotonic()))
    panic = PANIC in console.lower()
    if status or success != 1 or failures or panic:
        raise RuntimeError(
            f"guest failed (exit={status}, ready={ready}, pass={passed}, "
            f"success={success}, panic={panic}); markers={sorted(failures)!r}"
        )


def boot_guest(root, mode, env, payload):
    if mode not in ("pen", "pen-draw", "usb"):
        raise ValueError("invalid fixture mode")
    validate_payload(mode, payload)
    args = [
        "qemu-system-aarch64", "-machine", "virt", "-accel", "tcg",
        "-cpu", "cortex-a72", "-m", "512M", "-nodefaults", "-no-user-config",
        "-display", "none", "-monitor", "none", "-serial", "stdio", "-no-reboot",
        "-nic", "none", "-kernel", "Image", "-initrd", "initramfs",
        "-append", f"console=ttyAMA0 panic=-1 quiet rete_fixture={mode}-v1",
    ]
    if mode != "usb":
        run_qemu(args, root, env, None, None, payload, mode)
        return
    host, guest = socket.socketpair()
    with host, guest:
        args.extend([
            "-device", "qemu-xhci", "-chardev", f"socket,id=inst,fd={guest.fileno()}",
            "-device", "usb-serial,chardev=inst,serial=RETE-FIXTURE-665",
        ])
        run_qemu(args, root, env, host, guest, payload, mode)


def run_qemu(args, root, env, host, guest, payload, mode=None):
    fds = () if guest is None else (guest.fileno(),)
    with subprocess.Popen(
        args, cwd=root, env=env, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT, pass_fds=fds,
    ) as process:
        if guest is not None:
            guest.close()
        try:
            read_console(process, host, time.monotonic() + 120, payload, mode)
        finally:
            if process.poll() is None:
                process.kill()
