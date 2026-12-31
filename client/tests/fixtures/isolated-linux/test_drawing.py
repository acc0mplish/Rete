"""Synthetic host tests for the opt-in pen-draw guest."""

import os
from pathlib import Path
import subprocess
import time
import unittest
from unittest.mock import MagicMock, Mock, patch

from boot_guest import (
    APPROVED_RECORDS, DRAW_PASS, FAILURE_MARKERS, PEN_PASS, READY, SUCCESS, USB_PASS,
    boot_guest, read_console, validate_payload,
)
from verify_guest import fixture_inputs

DRAW_MARKER = b"RETE_PEN_DRAW_V1_PASS_65_FRAMES"
ROOT = Path("/unused")
PEN_INPUTS = (
    "pen-vm/pen-guest.c",
    "pen-vm/pen-reader.h",
    "pen-vm/pen-draw-child.h",
    "pen-vm/draw-input.c",
    "pen-vm/draw-surface.h",
    "pen-vm/pressure-stream.mjs",
    "src/lib/stylus.ts",
    "src/lib/stylus-channel.ts",
    "src/lib/stylus-session.ts",
    "src/lib/stylus-receiver.ts",
    "src/lib/stylus-application.ts",
    "src/lib/stylus-cursor.ts",
    "isolated-linux/build-initramfs.sh",
    "isolated-linux/build-drawing.sh",
)


def canonical_trace():
    rows = ["rete-pen-v1"]
    for index in range(65):
        tilt = min(index, 63) - 32
        pressure = index + 1 if index < 64 else 0
        rows.append(f"16 32 {pressure} {tilt} {-tilt} {int(index < 64)}")
    return ("\n".join(rows) + "\n").encode("ascii")


class DrawingTest(unittest.TestCase):
    def console(self, lines, *, status=0, mode="pen-draw", ending=b"\n"):
        endpoint = Mock(spec_set=["settimeout", "sendall"]) if mode == "usb" else None
        payload = APPROVED_RECORDS if endpoint is not None else None
        read_fd, write_fd = os.pipe()
        with os.fdopen(read_fd, "rb") as output:
            with os.fdopen(write_fd, "wb") as writer:
                writer.write(b"\n".join(lines) + ending)
            process = Mock(stdout=output)
            process.wait.return_value = status
            read_console(process, endpoint, time.monotonic() + 2, payload, mode=mode)

    def test_draw_success_and_original_pen_success(self):
        self.assertEqual(DRAW_PASS, DRAW_MARKER)
        self.console([DRAW_MARKER, SUCCESS])
        self.console([PEN_PASS, SUCCESS], mode="pen")
        self.console([READY, USB_PASS, SUCCESS], mode="usb")

    def test_missing_replayed_and_out_of_order_markers(self):
        for lines in (
            [SUCCESS],
            [DRAW_MARKER],
            [b"prefix " + DRAW_MARKER, SUCCESS],
            [DRAW_MARKER, DRAW_MARKER, SUCCESS],
            [DRAW_MARKER, SUCCESS, DRAW_MARKER],
            [DRAW_MARKER, SUCCESS, SUCCESS],
            [SUCCESS, DRAW_MARKER],
        ):
            with self.subTest(lines=lines), self.assertRaises(RuntimeError):
                self.console(lines)

    def test_conflicting_success_markers_in_either_order(self):
        for conflict in (PEN_PASS, USB_PASS):
            for lines in (
                [conflict, SUCCESS],
                [conflict, DRAW_MARKER, SUCCESS],
                [DRAW_MARKER, conflict, SUCCESS],
                [DRAW_MARKER, SUCCESS, conflict],
            ):
                with self.subTest(lines=lines), self.assertRaises(RuntimeError):
                    self.console(lines)
        for lines in ([DRAW_MARKER, SUCCESS], [PEN_PASS, DRAW_MARKER, SUCCESS]):
            with self.subTest(lines=lines), self.assertRaises(RuntimeError):
                self.console(lines, mode="pen")
        with self.assertRaises(RuntimeError):
            self.console([READY, USB_PASS, DRAW_MARKER, SUCCESS], mode="usb")

    def test_exit_or_guest_failure_overrides_success(self):
        with self.assertRaises(RuntimeError):
            self.console([DRAW_MARKER, SUCCESS], status=7)
        for failure in (READY, b"RETE_PEN_V1_FAIL evdev", b"Kernel panic"):
            with self.subTest(failure=failure), self.assertRaises(RuntimeError):
                self.console([DRAW_MARKER, SUCCESS, failure])

    def test_interrupted_record_after_success(self):
        markers = (READY, DRAW_MARKER, PEN_PASS, USB_PASS, SUCCESS, *FAILURE_MARKERS, b"Kernel panic")
        for ending in (b"", b"\r"):
            self.console([DRAW_MARKER, SUCCESS, b"[  1.0] Power down"], ending=ending)
            for marker in markers:
                with self.subTest(marker=marker, ending=ending), self.assertRaises(RuntimeError):
                    self.console([DRAW_MARKER, SUCCESS, marker], ending=ending)

    def test_malformed_terminal_after_success(self):
        for ending in (b"", b"\r", b"\n"):
            for marker in (SUCCESS, b"RETE_FIXTURE_FAILED"):
                with self.subTest(marker=marker, ending=ending), self.assertRaises(RuntimeError) as error:
                    self.console([DRAW_MARKER, SUCCESS, marker + b" private"], ending=ending)
                self.assertNotIn("private", str(error.exception))

    def test_invalid_mode_or_payload_rejected_before_io(self):
        validate_payload("pen-draw", None)
        for mode, payload in (
            ("pen-draw", APPROVED_RECORDS),
            ("pen-draw", b""),
            ("pen-draw-v1", None),
        ):
            with (
                self.subTest(mode=mode, payload=payload),
                patch("boot_guest.socket.socketpair") as socketpair,
                patch("boot_guest.subprocess.Popen") as popen,
            ):
                with self.assertRaises(ValueError):
                    validate_payload(mode, payload)
                with self.assertRaises(ValueError):
                    read_console(None, None, time.monotonic() + 2, payload, mode=mode)
                with self.assertRaises(ValueError):
                    boot_guest(ROOT, mode, {}, payload)
                socketpair.assert_not_called()
                popen.assert_not_called()

    def test_boot_uses_only_fixed_isolated_qemu_arguments(self):
        with (
            patch("boot_guest.socket.socketpair") as socketpair,
            patch("boot_guest.subprocess.Popen") as popen,
            patch("boot_guest.read_console") as read,
        ):
            process = MagicMock()
            process.poll.return_value = 0
            popen.return_value.__enter__.return_value = process
            boot_guest(ROOT, "pen-draw", {}, None)
            socketpair.assert_not_called()
        popen.assert_called_once_with(
            [
                "qemu-system-aarch64", "-machine", "virt", "-accel", "tcg",
                "-cpu", "cortex-a72", "-m", "512M", "-nodefaults", "-no-user-config",
                "-display", "none", "-monitor", "none", "-serial", "stdio", "-no-reboot",
                "-nic", "none", "-kernel", "Image", "-initrd", "initramfs",
                "-append", "console=ttyAMA0 panic=-1 quiet rete_fixture=pen-draw-v1",
            ],
            cwd=ROOT, env={}, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT, pass_fds=(),
        )
        read.assert_called_once()
        bound = read.call_args
        self.assertIs(bound.args[0], process)
        self.assertIsNone(bound.args[1])
        self.assertIsNone(bound.args[3])
        mode = bound.args[4] if len(bound.args) == 5 else bound.kwargs.get("mode")
        self.assertEqual(mode, "pen-draw")

    def collect_inputs(self, trace, *, missing=None):
        def read_input(path, *_args, **_kwargs):
            if missing is not None and path.as_posix().endswith("/" + missing):
                raise FileNotFoundError(missing)
            return path.name.encode("ascii")

        with (
            patch("verify_guest.input_bytes", side_effect=read_input),
            patch("verify_guest.put"),
            patch("verify_guest.subprocess.run") as generator,
        ):
            generator.return_value = subprocess.CompletedProcess([], 0, trace)
            return fixture_inputs(ROOT, "pen-draw", {})

    def test_stages_flat_canonical_inputs_and_no_usb_payload(self):
        trace = canonical_trace()
        inputs, payload = self.collect_inputs(trace)
        self.assertIsNone(payload)
        self.assertEqual(inputs["pen.trace"], trace)
        for path in PEN_INPUTS:
            if path.endswith((".mjs", ".ts")):
                continue
            name = Path(path).name
            self.assertEqual(inputs[name], name.encode("ascii"))

    def test_missing_canonical_input_fails_closed(self):
        for missing in PEN_INPUTS:
            with self.subTest(missing=missing), self.assertRaises(FileNotFoundError):
                self.collect_inputs(canonical_trace(), missing=missing)

    def test_missing_or_modified_trace_fails_closed(self):
        trace = canonical_trace()
        for invalid in (b"", trace.rsplit(b"\n", 2)[0] + b"\n", trace + trace,
                        trace.replace(b"16 32 1 ", b"16 32 2 ", 1)):
            with self.subTest(trace_length=len(invalid)), self.assertRaises(ValueError):
                self.collect_inputs(invalid)
