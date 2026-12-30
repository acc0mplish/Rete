"""Opt-in host transport tests using an anonymous pipe and a fake endpoint."""

import os
from pathlib import Path
import subprocess
import time
import unittest
from unittest.mock import MagicMock, Mock, patch

from boot_guest import PEN_PASS, READY, SUCCESS, USB_PASS, boot_guest, read_console
from verify_guest import fixture_inputs, main

FIRST = b'{"milliunits":1234,"unit":"volt"}\n'
SECOND = b'{"milliunits":2345,"unit":"volt"}\n'


class GuestTransportTest(unittest.TestCase):
    def setUp(self):
        self.payload = FIRST + SECOND
        self.endpoint = Mock(spec_set=["settimeout", "sendall"])
        self.root = Path("/unused")

    def collect_inputs(self, stdout, returncode=0):
        with (
            patch("verify_guest.input_bytes", return_value=b"fixture"),
            patch("verify_guest.put"),
            patch("verify_guest.subprocess.run") as generator,
        ):
            generator.return_value = subprocess.CompletedProcess([], 0, stdout)
            if returncode:
                generator.side_effect = subprocess.CalledProcessError(returncode, [], output=stdout)
            return fixture_inputs(self.root, "usb", {})

    def console(self, lines, *, status=0, pen=False):
        read_fd, write_fd = os.pipe()
        with os.fdopen(read_fd, "rb") as output:
            with os.fdopen(write_fd, "wb") as writer:
                writer.write(b"\n".join(lines) + b"\n")
            process = Mock(stdout=output)
            process.wait.return_value = status
            read_console(process, None if pen else self.endpoint,
                         time.monotonic() + 2, None if pen else self.payload)

    def test_generator_bytes_reach_sendall_without_reencoding(self):
        inputs, payload = self.collect_inputs(self.payload)
        self.assertIs(payload, self.payload)
        self.assertNotIn(payload, inputs.values())
        self.console([READY, USB_PASS, SUCCESS])
        self.endpoint.sendall.assert_called_once_with(payload)
        self.assertIs(self.endpoint.sendall.call_args.args[0], payload)

    def test_runner_keeps_generator_bytes_outside_build_archive(self):
        inputs, payload = self.collect_inputs(self.payload)
        workspace = MagicMock()
        workspace.__enter__.return_value = "/unused"
        with (
            patch("verify_guest.sys.argv", ["verify_guest.py", "usb"]),
            patch.dict(os.environ, {"TMPDIR": "/tmp", "PATH": "/unused"}, clear=True),
            patch("verify_guest.Path.resolve", return_value=Path("/tmp")),
            patch("verify_guest.Path.is_dir", return_value=True),
            patch("verify_guest.Path.lstat") as lstat,
            patch("verify_guest.os.umask"),
            patch("verify_guest.tempfile.TemporaryDirectory", return_value=workspace),
            patch("verify_guest.fixture_inputs", return_value=(inputs, payload)),
            patch("verify_guest.build_guest") as build,
            patch("verify_guest.boot_guest") as boot,
            patch("builtins.print"),
        ):
            lstat.return_value.st_mode = 0o40700
            lstat.return_value.st_uid = os.getuid()
            calls = Mock()
            calls.attach_mock(build, "build")
            calls.attach_mock(boot, "boot")
            self.assertEqual(main(), 0)
        self.assertEqual([call[0] for call in calls.mock_calls], ["build", "boot"])
        self.assertIs(build.call_args.args[2], inputs)
        self.assertIs(boot.call_args.args[3], payload)

    def test_generator_failure_cannot_admit_even_complete_stdout(self):
        with self.assertRaises(subprocess.CalledProcessError):
            self.collect_inputs(self.payload, returncode=1)
        with self.assertRaises(ValueError):
            self.collect_inputs(b"")

    def test_invalid_payload_rejected_before_boot_or_console_access(self):
        for invalid in (None, b"", FIRST, SECOND + FIRST, self.payload + b"\n",
                        self.payload.replace(b"volt", b"ampere"), bytearray(self.payload)):
            with self.subTest(invalid=invalid):
                with patch("boot_guest.socket.socketpair") as socketpair:
                    with self.assertRaises(ValueError):
                        boot_guest(self.root, "usb", {}, invalid)
                    socketpair.assert_not_called()
                with self.assertRaises(ValueError):
                    read_console(None, self.endpoint, time.monotonic() + 2, invalid)
                self.endpoint.sendall.assert_not_called()

    def test_no_send_without_ready_or_after_failure(self):
        for lines in ([b"prefix " + READY], [USB_PASS, READY], [SUCCESS, READY],
                      [b"RETE_FIXTURE_FAILED", READY], [b"Kernel panic", READY]):
            with self.subTest(lines=lines), self.assertRaises(RuntimeError):
                self.console(lines)
            self.endpoint.sendall.assert_not_called()

    def test_ready_sends_at_most_once_and_does_not_imply_success(self):
        for lines, status in (([READY], 0), ([READY, READY], 0),
                              ([READY, USB_PASS], 0), ([READY, PEN_PASS, SUCCESS], 0),
                              ([READY, USB_PASS, SUCCESS, SUCCESS], 0),
                              ([READY, USB_PASS, SUCCESS, b"RETE_FIXTURE_FAILED"], 0),
                              ([READY, USB_PASS, SUCCESS], 7)):
            with self.subTest(lines=lines, status=status):
                self.endpoint.reset_mock()
                with self.assertRaises(RuntimeError):
                    self.console(lines, status=status)
                self.endpoint.sendall.assert_called_once_with(self.payload)

    def test_send_error_cannot_report_success(self):
        self.endpoint.sendall.side_effect = BrokenPipeError
        with self.assertRaises(BrokenPipeError):
            self.console([READY, USB_PASS, SUCCESS])

    def test_pen_terminal_path(self):
        self.console([PEN_PASS, SUCCESS], pen=True)
        with self.assertRaises(RuntimeError):
            self.console([READY, PEN_PASS, SUCCESS], pen=True)
