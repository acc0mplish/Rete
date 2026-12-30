"""Isolated presentation lifecycle checks without a guest, child, or Xlib."""

from contextlib import ExitStack, nullcontext
import signal
import stat
import subprocess
from types import SimpleNamespace
import unittest
from unittest.mock import MagicMock, Mock, call, patch

import display
import display_server as xs
import driver


class LifetimeTests(unittest.TestCase):
    def setUp(self):
        self.stack = ExitStack()
        self.addCleanup(self.stack.close)
        self.server = Mock(pid=77, returncode=None)
        self.server.poll.return_value = None
        self.kill = self.replace(xs.os, "kill")

    def replace(self, target, name, **options):
        return self.stack.enter_context(patch.object(target, name, **options))

    def prepare(self):
        self.replace(display, "require_guest")
        self.replace(display, "trusted_frames")
        self.replace(display, "private_server",
                     return_value=nullcontext((self.server, Mock(), b"cookie")))
        self.replace(display, "authenticated_display")
        self.replace(display, "deadline", side_effect=lambda _: nullcontext())
        self.replace(driver, "deadline", side_effect=lambda _: nullcontext())
        self.view = self.replace(display, "PrivateView")
        self.view.return_value = Mock(
            round=0, order=display.ORDER, failed=False, awaiting_point=False)
        self.replace(driver.socket, "socketpair", return_value=(MagicMock(), MagicMock()))
        self.replace(driver.selectors, "DefaultSelector")
        self.launch = self.replace(driver.subprocess, "Popen")
        self.launch.return_value.poll.return_value = 0

        def present_round(*_):
            self.view.return_value.round += 1

        self.replace(driver, "present_round", side_effect=present_round)
        self.finish = self.replace(driver, "Exchange").return_value.finish
        self.finish.return_value = (b"result", b"")
        self.report = self.replace(driver, "report")

    def trial(self):
        return driver.child_report("fixture", "quic", "corpus", [None] * 8, display.private_view)

    def test_setup_failure_prevents_launch(self):
        self.prepare()
        self.view.side_effect = RuntimeError("map failed")
        with self.assertRaisesRegex(RuntimeError, "map failed"):
            self.trial()
        self.launch.assert_not_called()
        self.report.assert_not_called()

    def test_server_exits_while_finishing(self):
        self.prepare()

        def finish():
            self.server.poll.return_value = 0
            return b"result", b""

        self.finish.side_effect = finish
        with self.assertRaisesRegex(RuntimeError, "exited during trial"):
            self.trial()
        self.report.assert_not_called()
        self.launch.return_value.stdout.close.assert_called_once()
        self.launch.return_value.stderr.close.assert_called_once()

    def test_final_sync_failure_prevents_report(self):
        self.prepare()
        self.view.return_value._sync.side_effect = TimeoutError()
        with self.assertRaises(TimeoutError):
            self.trial()
        self.finish.assert_called_once()
        self.report.assert_not_called()

    def test_exchange_setup_failure_reaps_child(self):
        self.prepare()
        child = self.launch.return_value
        child.poll.return_value = None
        driver.Exchange.side_effect = OSError()
        with self.assertRaises(OSError):
            self.trial()
        child.kill.assert_called_once()
        child.wait.assert_called_once_with(timeout=2)
        child.stdout.close.assert_called_once()
        child.stderr.close.assert_called_once()

    def test_already_exited_even_zero_is_failure(self):
        self.server.poll.return_value = 0
        with self.assertRaises(RuntimeError):
            xs.stop_server(self.server)
        self.kill.assert_not_called()

    def test_controlled_shutdown(self):
        self.server.wait.return_value = 0
        xs.stop_server(self.server)
        self.kill.assert_called_once_with(77, signal.SIGTERM)
        self.server.wait.assert_called_once_with(timeout=1)
        self.server.kill.assert_not_called()

    def test_killed_server_is_failure(self):
        self.server.poll.side_effect = [None, -9]
        self.server.wait.return_value = -9
        with self.assertRaises(RuntimeError):
            xs.stop_server(self.server)
        self.kill.assert_called_once_with(77, signal.SIGTERM)

    def test_timed_out_shutdown_reaps_but_fails(self):
        self.server.wait.side_effect = [subprocess.TimeoutExpired("fixture", 1), -9]
        with self.assertRaises(subprocess.TimeoutExpired):
            xs.stop_server(self.server)
        self.server.kill.assert_called_once()
        self.assertEqual(self.server.wait.call_args_list, [call(timeout=1)] * 2)

    def test_startup_failure_stops_server_and_closes_pin(self):
        self.replace(xs.tempfile, "TemporaryDirectory", return_value=nullcontext("/unused"))
        self.replace(xs, "write_authority")
        self.replace(xs.subprocess, "Popen", return_value=self.server)
        self.replace(xs.os.path, "lexists", return_value=True)
        self.replace(xs.os, "open", return_value=123)
        close = self.replace(xs.os, "close")
        self.replace(xs, "check_identity", side_effect=RuntimeError("bad lock"))
        self.server.poll.side_effect = [None, None, 0]
        self.server.wait.return_value = 0
        with self.assertRaisesRegex(RuntimeError, "bad lock"), xs.private_server():
            self.fail("accepted bad lock")
        close.assert_called_once_with(123)
        self.kill.assert_called_once_with(77, signal.SIGTERM)
        self.server.wait.assert_called_once_with(timeout=1)

    def test_residual_identity_and_lock_pid(self):
        self.server.returncode = -9
        lock = self.replace(xs, "LOCK_PATH")
        sock = self.replace(xs, "SOCKET_PATH")
        pinned = self.replace(xs.os, "fstat")
        read = self.replace(xs.os, "pread", return_value=b"        77\n")
        for path, mode in ((lock, stat.S_IFREG), (sock, stat.S_IFSOCK)):
            info = SimpleNamespace(st_mode=mode, st_uid=1000, st_nlink=1, st_size=11,
                                   st_dev=1, st_ino=2)
            pinned.return_value = info
            path.lstat.return_value = SimpleNamespace(st_dev=1, st_ino=3)
            with self.assertRaises(RuntimeError):
                xs.remove_residual(path, 123, self.server)
            path.unlink.assert_not_called()
            path.lstat.return_value = info
            xs.remove_residual(path, 123, self.server)
            path.unlink.assert_called_once()
        read.return_value = b"78\n"
        with self.assertRaises(RuntimeError):
            xs.remove_residual(lock, 123, self.server)
        lock.unlink.assert_called_once()

    def readiness(self):
        self.replace(xs.os, "O_PATH", create=True, new=0)
        self.replace(xs.os.path, "lexists", return_value=True)
        self.pin = self.replace(xs, "pin_path", side_effect=[11, 12])
        self.identity = self.replace(xs, "check_identity")
        self.replace(xs, "remove_residual")
        self.clock = self.replace(xs, "time")
        self.clock.monotonic.return_value = 0
        transport = self.replace(xs, "socket")
        self.first, self.second = MagicMock(), MagicMock()
        for channel in (self.first, self.second):
            channel.__enter__.return_value = channel
            channel.getsockopt.return_value = xs.struct.pack("3i", 77, 1000, 1000)
        self.first.connect.side_effect = ConnectionRefusedError(xs.errno.ECONNREFUSED, "early")
        transport.socket.side_effect = [self.first, self.second]
        self.resources = self.stack.enter_context(ExitStack())

    def test_refusal_then_ready(self):
        self.readiness()
        self.clock.sleep.side_effect = lambda _: self.first.__exit__.assert_called_once()
        self.assertIs(xs.private_channel(self.resources, self.server), self.second)
        self.assertEqual(self.pin.call_count, 2)
        self.second.connect.assert_called_once_with(str(xs.SOCKET_PATH))
        self.second.__exit__.assert_not_called()
        self.resources.close()
        self.second.__exit__.assert_called_once()

    def test_refusal_at_setup_deadline(self):
        self.readiness()
        self.clock.monotonic.side_effect = [0, 4.99, 4.99, 4.99, 5]
        with self.assertRaisesRegex(RuntimeError, "startup timed out"):
            xs.private_channel(self.resources, self.server)
        self.assertAlmostEqual(self.first.settimeout.call_args.args[0], 0.01)
        self.first.__exit__.assert_called_once()
        self.second.connect.assert_not_called()

    def test_refusal_then_changed_lock(self):
        self.readiness()
        def validate(path, fd, pid):
            if self.first.connect.called and (path, fd, pid) == (xs.LOCK_PATH, 11, 77):
                raise RuntimeError("wrong X lock owner")
        self.identity.side_effect = validate
        with self.assertRaisesRegex(RuntimeError, "wrong X lock owner"):
            xs.private_channel(self.resources, self.server)
        self.second.connect.assert_not_called()
