"""Synthetic checks for the recovery report and explicit recovery invocation."""

from contextlib import contextmanager, nullcontext
from copy import deepcopy
import json
import sys
import types
import unittest
from unittest.mock import MagicMock, Mock, patch

import display
import driver
from protocol import DIGEST, MARKER, OLD_MARKER, ORDER, UDP
from recovery_report import RECOVERY_MARKER, recovery_report


SUMMARY = (b"test result: ok. 1 passed; 0 failed; 0 ignored; 0 measured; "
           b"0 filtered out; finished in 0.00s\n")


class RecoveryReportTests(unittest.TestCase):
    def setUp(self):
        self.frames = [{"bytes": 123 + index} for index in range(len(ORDER))]
        self.value = {
            "carrier": "quic", "schemaVersion": 1, "onlyLoopback": True,
            "udp": UDP["quic"], "corpusSha256": DIGEST,
            "loss": {
                "generation": 1, "connectUs": 1, "handshakeUs": 2,
                "handshakeBytes": [1, 2, 3], "side": 64,
                "declaredBytes": self.frames[0]["bytes"] + 52,
                "partialBytes": (self.frames[0]["bytes"] + 52) // 2,
                "completed": False,
            },
            "reconnect": {
                "generation": 2, "connectUs": 1, "handshakeUs": 2,
                "handshakeBytes": [1, 2, 3],
                "rounds": [
                    {"side": side, "screenBytes": self.frames[2 + index]["bytes"] + 52,
                     "inputBytes": 46, "elapsedUs": 1}
                    for index, side in enumerate((64, 256))
                ],
            },
            "staleRejected": True, "partialRejected": True,
            "presentation": "xvfb-quadrants-v1",
        }

    def output(self, value, marker=RECOVERY_MARKER, summary=SUMMARY):
        line = marker + b" " + json.dumps(value, separators=(",", ":")).encode() + b"\n"
        return line + summary

    def check(self, value, carrier="quic", frames=None, **kwargs):
        frames = self.frames if frames is None else frames
        return recovery_report(self.output(value, **kwargs), b"", carrier, frames)

    def test_accepts_both_fixed_carriers(self):
        for carrier in UDP:
            with self.subTest(carrier=carrier):
                value = deepcopy(self.value)
                value["carrier"] = carrier
                value["udp"] = UDP[carrier]
                self.assertEqual(self.check(value, carrier), value)
                self.assertEqual(recovery_report(
                    bytearray(self.output(value)), bytearray(), carrier, self.frames,
                ), value)

    def test_rejects_malformed_markers_and_test_summary(self):
        value = self.value
        torn = (RECOVERY_MARKER + b" " + json.dumps(value, separators=(",", ":")).encode()
                + SUMMARY)
        duplicate = self.output(value, summary=SUMMARY * 2)
        for stdout in (
            self.output(value, marker=b"RETE_SESSION_VIEW_REPORT"),
            self.output(value, marker=OLD_MARKER),
            self.output(value).replace(RECOVERY_MARKER, MARKER + b" " + RECOVERY_MARKER),
            self.output(value) + self.output(value),
            torn,
            b"RETE_SESSION_RECOVERY_REPORT " + json.dumps(value).encode() + b"\n",
        ):
            with self.subTest(stdout=stdout), self.assertRaises(ValueError):
                recovery_report(stdout, b"", "quic", self.frames)
        for stderr in (RECOVERY_MARKER, OLD_MARKER):
            with self.subTest(stderr=stderr), self.assertRaises(ValueError):
                recovery_report(self.output(value), stderr, "quic", self.frames)
        for summary in (
            b"", SUMMARY.replace(b"1 passed", b"0 passed"),
            SUMMARY.replace(b"1 passed", b"2 passed"),
            SUMMARY.replace(b"0 failed", b"1 failed"), duplicate,
        ):
            with self.subTest(summary=summary), self.assertRaises(ValueError):
                self.check(value, summary=summary)

    def test_accepts_marker_only_on_its_own_line_after_nocapture_prefix(self):
        prefix = b"test restricted_recovery_quic ... "
        report = self.output(self.value)
        with self.assertRaises(ValueError):
            recovery_report(prefix + report, b"", "quic", self.frames)
        self.assertEqual(
            recovery_report(prefix + b"\n" + report, b"", "quic", self.frames),
            self.value,
        )

    def test_rejects_invalid_bool_integer_and_extra_fields(self):
        for mutate in (
            lambda v: v.update(onlyLoopback=1),
            lambda v: v.update(staleRejected=1),
            lambda v: v.update(partialRejected=False),
            lambda v: v.update(schemaVersion=True),
            lambda v: v.update(presentation="xvfb-quadrants-v2"),
            lambda v: v["loss"].update(completed=0),
            lambda v: v["loss"].update(connectUs=True),
            lambda v: v["loss"]["handshakeBytes"].append(4),
            lambda v: v["reconnect"]["rounds"][0].update(elapsedUs=True),
            lambda v: v.update(rawBytes=[1, 2]),
            lambda v: v["loss"].update(extra=1),
            lambda v: v["reconnect"]["rounds"][0].update(extra=1),
        ):
            value = deepcopy(self.value)
            mutate(value)
            with self.subTest(value=value), self.assertRaises(ValueError):
                self.check(value)
        line = self.output(self.value).replace(b'"schemaVersion":1',
                                               b'"schemaVersion":1,"schemaVersion":1')
        with self.assertRaises(ValueError):
            recovery_report(line, b"", "quic", self.frames)

    def test_rejects_stale_truncated_and_wrong_loss_frames(self):
        for mutate in (
            lambda v: v.update(staleRejected=False),
            lambda v: v.update(partialRejected=False),
            lambda v: v["loss"].update(partialBytes=v["loss"]["partialBytes"] - 1),
            lambda v: v["loss"].update(partialBytes=0),
            lambda v: v["loss"].update(declaredBytes=v["loss"]["declaredBytes"] - 1),
            lambda v: v["loss"].update(completed=True),
            lambda v: v["loss"].update(generation=2),
            lambda v: v["loss"].update(side=256),
            lambda v: v["loss"].update(handshakeUs=False),
        ):
            value = deepcopy(self.value)
            mutate(value)
            with self.subTest(value=value), self.assertRaises(ValueError):
                self.check(value)
        with self.assertRaises(ValueError):
            self.check(self.value, frames=self.frames[:4])

    def test_rejects_wrong_generation_two_round_measurements(self):
        for mutate in (
            lambda v: v["reconnect"].update(generation=1),
            lambda v: v["reconnect"].update(connectUs=12_000_001),
            lambda v: v["reconnect"]["rounds"][0].update(side=256),
            lambda v: v["reconnect"]["rounds"][0].update(
                screenBytes=self.frames[0]["bytes"] + 52),
            lambda v: v["reconnect"]["rounds"][1].update(inputBytes=45),
            lambda v: v["reconnect"]["rounds"][1].update(elapsedUs=12_000_001),
            lambda v: v["reconnect"]["rounds"][1].update(rounds=[]),
            lambda v: v["reconnect"].update(handshakeBytes=[1, 2]),
        ):
            value = deepcopy(self.value)
            mutate(value)
            with self.subTest(value=value), self.assertRaises(ValueError):
                self.check(value)
        value = deepcopy(self.value)
        value["loss"].update(connectUs=12_000_000)
        value["loss"].update(handshakeUs=10_000_000)
        value["reconnect"].update(connectUs=12_000_000)
        value["reconnect"].update(handshakeUs=10_000_000)
        for row in value["reconnect"]["rounds"]:
            row["elapsedUs"] = 12_000_000
        self.assertEqual(self.check(value), value)


class DisplayRecoveryOrderTests(unittest.TestCase):
    def test_required_rounds_strict_bool_and_fixed_orders(self):
        self.assertEqual(display.required_rounds(False), ORDER)
        self.assertEqual(display.required_rounds(True), ORDER[2:4])
        self.assertEqual(display.required_rounds(True), ((2, 64), (2, 256)))
        for bad in (1, 0, None, "recovery", ORDER[2:4], ORDER):
            with self.subTest(bad=bad), self.assertRaises(RuntimeError):
                display.required_rounds(bad)

    def view(self, recovery):
        view = display.PrivateView.__new__(display.PrivateView)
        view.order = display.required_rounds(recovery)
        view.round = 0
        view.awaiting_point = False
        view.failed = False
        return view

    def test_recovery_rejects_ordinary_and_reordered_rounds(self):
        view = self.view(True)
        for g, side in ((1, 64), (2, 256), (3, 64), (4, 256), (2, 128)):
            with self.subTest(g=g, side=side), self.assertRaises(RuntimeError):
                view._check_round(g, side, False)
        for g, side in ((True, 64), (2, False)):
            with self.subTest(g=g, side=side), self.assertRaises(RuntimeError):
                view._check_round(g, side, False)
        view._check_round(2, 64, False)
        view.failed = False
        view.round = 1
        for g, side in ((1, 64), (2, 64), (3, 64), (4, 256)):
            with self.subTest(round=1, g=g, side=side), self.assertRaises(RuntimeError):
                view._check_round(g, side, False)
        view._check_round(2, 256, False)
        view.failed = False
        view.round = 2
        with self.assertRaises(RuntimeError):
            view._check_round(2, 64, False)

    def test_ordinary_keeps_all_eight_rounds_in_order(self):
        view = self.view(False)
        self.assertEqual(len(view.order), 8)
        for index, (g, side) in enumerate(ORDER):
            view.failed = False
            view.round = index
            view._check_round(g, side, False)
        view.failed = False
        view.round = 8
        with self.assertRaises(RuntimeError):
            view._check_round(1, 64, False)
        view.failed = False
        view.round = 0
        with self.assertRaises(RuntimeError):
            view._check_round(2, 64, False)


class DriverRecoveryTests(unittest.TestCase):
    def setUp(self):
        self.frames = [{"bytes": 123 + index} for index in range(len(ORDER))]

    @contextmanager
    def private_view(self):
        yield object()

    def child_report(self, recovery):
        child = Mock()
        child.stdout = Mock()
        child.stderr = Mock()
        child.poll.return_value = 0
        parent = MagicMock()
        endpoint = MagicMock()
        exchange = MagicMock()
        exchange.finish.return_value = (b"stdout", b"stderr")
        view = object()
        calls = []
        modes = []

        @contextmanager
        def private_view(*args, **kwargs):
            modes.append((args, kwargs))
            yield view

        def present(read, ack, current, g, side, frame):
            calls.append((g, side, frame))

        with (
            patch.object(driver, "require_waitable_children"),
            patch.object(driver.socket, "socketpair", return_value=(parent, endpoint)),
            patch.object(driver.subprocess, "Popen", return_value=child) as launch,
            patch.object(driver, "deadline", lambda *_: nullcontext()),
            patch.object(driver.selectors, "DefaultSelector"),
            patch.object(driver, "Exchange", return_value=exchange),
            patch.object(driver, "present_round", side_effect=present),
            patch.object(driver, "report", return_value="normal") as normal,
            patch.object(driver, "recovery_report", return_value="recovery") as recovered,
        ):
            result = driver.child_report("/lab/test", "quic", "/lab/corpus",
                                         self.frames, private_view, recovery)
        args, kwargs = launch.call_args
        expected = "restricted_recovery_quic" if recovery else "restricted_quic"
        self.assertEqual(args[0], ["/lab/test", "--ignored", "--exact", expected,
                                   "--nocapture"])
        self.assertEqual(kwargs["env"], {
            "RETE_SESSION_LAB": "quic", "RETE_SESSION_CORPUS": "/lab/corpus",
            "RETE_SESSION_CORPUS_SHA256": DIGEST, "RETE_SESSION_PRESENTATION": driver.MODE,
        })
        return result, calls, normal, recovered, modes

    def test_recovery_presents_only_generation_two(self):
        result, calls, normal, recovered, modes = self.child_report(True)
        self.assertEqual(result, "recovery")
        self.assertEqual(modes, [((), {"recovery": True})])
        self.assertEqual([(g, side) for g, side, _ in calls], [(2, 64), (2, 256)])
        self.assertEqual([frame for _, _, frame in calls], self.frames[2:4])
        normal.assert_not_called()
        recovered.assert_called_once_with(b"stdout", b"stderr", "quic", self.frames)

    def test_default_invocation_is_preserved(self):
        result, calls, normal, recovered, modes = self.child_report(False)
        self.assertEqual(result, "normal")
        self.assertEqual(modes, [((), {})])
        self.assertEqual([(g, side) for g, side, _ in calls], list(ORDER))
        self.assertEqual([frame for _, _, frame in calls], self.frames)
        recovered.assert_not_called()
        normal.assert_called_once_with(b"stdout", b"stderr", "quic", self.frames)

    def test_run_accepts_only_explicit_second_recovery_arg(self):
        view = object()
        with (
            patch.dict(driver.os.environ, {
                "RETE_SESSION_LAB": "quic", "RETE_SESSION_CORPUS": "/lab/corpus",
                "RETE_SESSION_CORPUS_SHA256": DIGEST,
                "RETE_SESSION_PRESENTATION": driver.MODE,
            }, clear=True),
            patch.dict(sys.modules, {"display": types.SimpleNamespace(
                private_view=view)}),
            patch.object(driver, "guard_environment"),
            patch.object(driver, "corpus", return_value=self.frames),
            patch.object(driver, "executable", return_value="/lab/test"),
            patch.object(driver, "child_report", return_value="ok") as child,
        ):
            self.assertEqual(driver.run(["/lab/test"]), "ok")
            child.assert_called_once_with("/lab/test", "quic", "/lab/corpus",
                                          self.frames, view, False)
            child.reset_mock()
            self.assertEqual(driver.run(["/lab/test", "--recovery"]), "ok")
            child.assert_called_once_with("/lab/test", "quic", "/lab/corpus",
                                          self.frames, view, True)
            for args in (["/lab/test", "--other"], ["/lab/test", "--recovery", "x"]):
                with self.assertRaises(ValueError):
                    driver.run(args)
