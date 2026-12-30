"""Display-free parser and dispatch tests for the mobile shortcut fixture."""

import importlib.util
import io
from pathlib import Path
import unittest
from unittest.mock import patch


SPEC = importlib.util.spec_from_file_location(
    "mobile_shortcut_target", Path(__file__).with_name("mobile-shortcut-target.py")
)
fixture = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(fixture)

ANDROID = b"RETE_MOBILE_SHORTCUT_V1 android 1 AltLeft+ KeyA+ KeyA- AltLeft-\n"
IOS = b"RETE_MOBILE_SHORTCUT_V1 ios 1 AltLeft+ KeyA+ KeyA- AltLeft-\n"


class ShortcutRecords(unittest.TestCase):
    def test_exact_pair_dispatches_in_order(self):
        expected = (
            ("android", 1, ("AltLeft+", "KeyA+", "KeyA-", "AltLeft-")),
            ("ios", 1, ("AltLeft+", "KeyA+", "KeyA-", "AltLeft-")),
        )
        with patch.object(fixture, "replay") as replay:
            self.assertEqual(fixture.run(io.BytesIO(ANDROID + IOS)), expected)
        replay.assert_called_once_with(expected)

    def test_dispatch_uses_fields_from_each_validated_line(self):
        alternate = (
            b"RETE_MOBILE_SHORTCUT_V1 first 2 AltLeft+ AltLeft-\n"
            b"RETE_MOBILE_SHORTCUT_V1 second 1 KeyA+ KeyA-\n"
        )
        with patch.object(fixture, "EXPECTED", alternate), patch.object(fixture, "replay") as replay:
            fixture.run(io.BytesIO(alternate))
        replay.assert_called_once_with((
            ("first", 2, ("AltLeft+", "AltLeft-")),
            ("second", 1, ("KeyA+", "KeyA-")),
        ))

    def test_read_is_bounded(self):
        stream = io.BytesIO(ANDROID + IOS + b"x" * 1024)
        with self.assertRaisesRegex(ValueError, "byte limit"):
            fixture.read_records(stream)
        self.assertEqual(stream.tell(), len(ANDROID + IOS) + 1)

    def test_invalid_stream_never_dispatches(self):
        valid = ANDROID + IOS
        cases = {
            "empty": b"",
            "missing Android": IOS,
            "missing iOS": ANDROID,
            "reversed": IOS + ANDROID,
            "duplicate": ANDROID + ANDROID,
            "third record": valid + IOS,
            "missing final LF": valid[:-1],
            "CRLF": valid.replace(b"\n", b"\r\n"),
            "extra period": valid[:-1] + b".\n",
            "trailing LF": valid + b"\n",
            "unknown platform": valid.replace(b"ios", b"web"),
            "wrong Android target": ANDROID.replace(b" 1 ", b" 2 ") + IOS,
            "wrong iOS target": ANDROID + IOS.replace(b" 1 ", b" 2 "),
            "invented chord": valid.replace(b"KeyA+", b"KeyB+"),
            "missing release": valid.replace(b" AltLeft-", b""),
            "embedded NUL": valid.replace(b"KeyA+", b"Key\x00+"),
            "non-ASCII": valid.replace(b"KeyA+", b"Key\xff+"),
        }
        for label, raw in cases.items():
            with self.subTest(label=label), patch.object(fixture, "replay") as replay:
                with self.assertRaises(ValueError):
                    fixture.run(io.BytesIO(raw))
                replay.assert_not_called()


if __name__ == "__main__":
    unittest.main()
