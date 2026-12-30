"""Synthetic contract checks. No processes, display, or actual corpus needed."""

from copy import deepcopy
from io import BytesIO, StringIO
import json
import signal
import struct
import unittest
from unittest.mock import Mock, patch

import driver
from protocol import DIGEST, MARKER, OLD_MARKER, ORDER, digest, present_round, report


class CoordinatorTests(unittest.TestCase):
    def test_inherited_ignored_sigchld_prevents_launch(self):
        private_view = Mock()
        with (
            patch.object(signal, "getsignal", return_value=signal.SIG_IGN) as disposition,
            patch.object(signal, "signal") as install,
            patch.object(driver, "run") as run,
            patch.object(driver.subprocess, "Popen") as launch,
            patch.object(driver.sys, "stderr", StringIO()),
        ):
            self.assertEqual(driver.main(), 1)
            disposition.assert_called_once_with(signal.SIGCHLD)
            install.assert_not_called()
            run.assert_not_called()
            with self.assertRaises(ValueError):
                driver.child_report("/unused", "quic", "/unused", [], private_view)
            private_view.assert_not_called()
            launch.assert_not_called()


class FakeView:
    def __init__(self, events):
        self.events = events

    def present(self, *args):
        self.events.append(("present", args))

    def point(self, *args):
        self.events.append(("point", args))


class RoundTests(unittest.TestCase):
    def setUp(self):
        self.events = []
        self.payload = b"synthetic envelope bytes"
        self.frame = {"bytes": len(self.payload), "sha256": digest(self.payload)}

    def exchange(self, g, side, wire):
        def ack(header, callback, *args):
            callback(*args)
            self.events.append(("ack", header))

        present_round(BytesIO(wire).read, ack, FakeView(self.events), g, side, self.frame)

    def test_all_fixed_rounds(self):
        for g, side in ORDER:
            with self.subTest(g=g, side=side):
                self.events.clear()
                x = side * (3 if g in (2, 4) else 1) // 4
                y = side * (3 if g in (3, 4) else 1) // 4
                video = struct.pack(">cBH", b"D", g, side)
                point = struct.pack(">cBH", b"I", g, side)
                wire = video + struct.pack(">I", len(self.payload)) + self.payload
                self.exchange(g, side, wire + point + struct.pack(">HH", x, y))
                self.assertEqual(self.events, [
                    ("present", (g, side, self.payload)), ("ack", video),
                    ("point", (g, side, x, y)), ("ack", point),
                ])

    def test_bad_video_never_reaches_view(self):
        header = b"D\x01\x00\x40"
        length = struct.pack(">I", len(self.payload))
        for wire in (b"I" + header[1:], b"D\x02" + header[2:],
                     header + struct.pack(">I", 30001),
                     header + length + self.payload[:-1],
                     header + length + b"x" + self.payload[1:]):
            with self.subTest(wire=wire), self.assertRaises(ValueError):
                self.exchange(1, 64, wire)
                self.fail("accepted malformed video")
        self.assertEqual(self.events, [])

    def test_wrong_quadrant_never_reaches_pointer(self):
        wire = b"D\x01\x00\x40" + struct.pack(">I", len(self.payload)) + self.payload
        with self.assertRaises(ValueError):
            self.exchange(1, 64, wire + b"I\x01\x00\x40" + struct.pack(">HH", 48, 16))
        self.assertEqual([event for event, _ in self.events], ["present", "ack"])


class ReportTests(unittest.TestCase):
    def setUp(self):
        self.frames = [{"bytes": 123}] * 8
        self.value = {
            "schemaVersion": 3, "presentation": "xvfb-quadrants-v1",
            "carrier": "quic", "onlyLoopback": True, "udp": "available",
            "corpusSha256": DIGEST, "generations": [
                {
                    "generation": g, "connectUs": 1, "handshakeUs": 2,
                    "handshakeBytes": [1, 2, 3],
                    "rounds": [
                        {"side": side, "screenBytes": 175, "inputBytes": 46, "elapsedUs": 1}
                        for side in (64, 256)
                    ],
                }
                for g in range(1, 5)
            ],
        }

    def line(self, value):
        return MARKER + b" " + json.dumps(value).encode() + b"\n"

    def test_single_complete_v3_report(self):
        self.assertEqual(report(self.line(self.value), b"", "quic", self.frames), self.value)

    def test_observed_phase_limits(self):
        generation = self.value["generations"][-1]
        for item, key, limit in (
            (generation, "connectUs", 12_000_000),
            (generation, "handshakeUs", 10_000_000),
            (generation["rounds"][-1], "elapsedUs", 12_000_000),
        ):
            with self.subTest(key=key):
                item[key] = limit
                self.assertEqual(report(self.line(self.value), b"", "quic", self.frames), self.value)
                item[key] += 1
                with self.assertRaises(ValueError):
                    report(self.line(self.value), b"", "quic", self.frames)
                item[key] = 1

    def test_trial_includes_setup_and_both_rounds_across_generations(self):
        for generation in self.value["generations"]:
            generation.update(connectUs=8_000_000, handshakeUs=6_000_000)
            for row in generation["rounds"]:
                row["elapsedUs"] = 8_000_000
        self.assertEqual(report(self.line(self.value), b"", "quic", self.frames), self.value)
        self.value["generations"][-1]["rounds"][-1]["elapsedUs"] += 1
        with self.assertRaises(ValueError):
            report(self.line(self.value), b"", "quic", self.frames)

    def test_rejects_torn_mixed_or_duplicate_report(self):
        line = self.line(self.value)
        duplicate_key = line.replace(b'"schemaVersion": 3', b'"schemaVersion": 3, "schemaVersion": 3')
        for output in (line[:-1], line * 2, line + OLD_MARKER + b" {}\n", duplicate_key):
            with self.subTest(output=output), self.assertRaises(ValueError):
                report(output, b"", "quic", self.frames)

    def test_rejects_wrong_round_order_or_byte_counts(self):
        for key, bad in (("side", 256), ("screenBytes", 174), ("inputBytes", 45), ("elapsedUs", True)):
            value = deepcopy(self.value)
            value["generations"][0]["rounds"][0][key] = bad
            with self.subTest(key=key), self.assertRaises(ValueError):
                report(self.line(value), b"", "quic", self.frames)
