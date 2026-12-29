"""Synthetic wev fixtures for the isolated PRD-356 verifier."""

import importlib.util
import io
import json
from pathlib import Path
import unittest
from unittest.mock import patch


SPEC = importlib.util.spec_from_file_location(
    "verify_wlr_korean", Path(__file__).with_name("verify-wlr-korean.py")
)
korean = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(korean)

CHARS = "\uac01\ub2ed\ud55c\u97d3A\uae00\ud55c\ud55c"
ENV = {
    "RETE_TEST_IME_COMMITS": json.dumps(list(CHARS)),
    "RETE_TEST_CLICK_X": "0.25",
    "RETE_TEST_CLICK_Y": "0.75",
}
POINTER = (
    "[14: wl_pointer] enter: serial: 24; surface: 3, x, y: 0.000000, 0.000000\n"
    "[14: wl_pointer] motion: time: 0; x, y: 135.000000, 719.000000\n"
    "[14: wl_pointer] button: serial: 25; time: 1; button: 272 (left), "
    "state: 1 (pressed)\n"
    "[14: wl_pointer] button: serial: 26; time: 2; button: 272 (left), "
    "state: 0 (released)\n"
)


def key_records(observer, serial_base=23):
    records = []
    for char in CHARS:
        name = char if char == "A" else f"U{ord(char):04X}"
        keysym = ord(char) if char == "A" else 0x01000000 + ord(char)
        for state, utf8 in (("1 (pressed)", char), ("0 (released)", "")):
            offset = len(records)
            records.append(
                f"[{observer}:     wl_keyboard] key: serial: {serial_base + offset}; "
                f"time: {74293122 + offset}; key: 9; state: {state}\n"
                f"                      sym: {name:<12} ({keysym}), utf8: '{utf8}'\n"
            )
    return records


KEYS = key_records(15)
MIRROR = key_records(17, 200)
SINGLE = POINTER + "".join(KEYS)
MIRRORED = (
    POINTER + POINTER.replace("[14:", "[16:")
    + "".join(first + second for first, second in zip(KEYS, MIRROR))
)


class KoreanFixtureTests(unittest.TestCase):
    def assert_rejected(self, log, env=ENV):
        with self.assertRaises(korean.InvalidFixture):
            korean.verify(io.StringIO(log), env)

    def test_single_observer_and_restart(self):
        for _ in range(2):
            self.assertEqual(korean.verify(io.StringIO(SINGLE), ENV), (135, 719))

    def test_mirrored_observers(self):
        self.assertEqual(korean.verify(io.StringIO(MIRRORED), ENV), (135, 719))

    def test_preserves_non_key_records(self):
        metadata = "[15: wl_keyboard] keymap: format: 1, size: 100\n"
        result = korean.keyboard_events(io.StringIO(metadata + SINGLE), tuple(CHARS))
        self.assertEqual("".join(result), metadata + POINTER)

    def test_invalid_environment(self):
        for value in (
            None, "", "{", json.dumps(CHARS), "[]", json.dumps(list(CHARS[:-1])),
            json.dumps(list(CHARS + "A")), json.dumps(list(CHARS[::-1])),
            json.dumps([ord(char) for char in CHARS]),
        ):
            with self.subTest(value=value):
                env = dict(ENV)
                if value is None:
                    env.pop("RETE_TEST_IME_COMMITS")
                else:
                    env["RETE_TEST_IME_COMMITS"] = value
                self.assert_rejected(SINGLE, env)
        self.assert_rejected(SINGLE, dict(ENV, RETE_TEST_CLICK_X="0.50"))

    def test_wrong_keyboard_streams(self):
        for log in (
            POINTER,
            SINGLE.replace(KEYS[0], "", 1),
            SINGLE.replace(KEYS[-1], "", 1),
            SINGLE + "".join(KEYS[-2:]),
            POINTER + "".join(KEYS[2:4] + KEYS[:2] + KEYS[4:]),
            SINGLE.replace(f"utf8: '{CHARS[0]}'", "utf8: 'A'", 1),
            SINGLE.replace(f"utf8: '{CHARS[0]}'", f"utf8: '{CHARS[0]}A'", 1),
            SINGLE.replace(KEYS[1], KEYS[1].replace("0 (released)", "1 (pressed)"), 1),
            SINGLE.replace(KEYS[1], KEYS[1].replace("key: 9;", "key: 2;"), 1),
            SINGLE.replace(KEYS[0], KEYS[0].splitlines(keepends=True)[0], 1),
            SINGLE + "                      sym: A (65), utf8: 'A'\n",
            SINGLE + "[15: wl_keyboard] key: unexpected\n",
            MIRRORED.replace(MIRROR[-1], "", 1),
            MIRRORED.replace(MIRROR[0], MIRROR[0].replace("time: 74293122", "time: 99"), 1),
            MIRRORED.replace("[17:", "[017:"),
            MIRRORED + KEYS[0].replace("[15:", "[19:"),
            SINGLE + "[17: wl_keyboard] keymap: format: 1, size: 100\n",
        ):
            with self.subTest(log=log):
                self.assert_rejected(log)

    def test_invalid_symbol_records(self):
        release_header, release_symbol = KEYS[1].splitlines(keepends=True)
        for replacement in (
            "",
            release_symbol + release_symbol,
            release_symbol.replace("utf8: ''", f"utf8: '{CHARS[0]}'"),
            release_symbol.replace("(16821249)", "(16821250)"),
            release_symbol.replace("utf8: ''", "utf8: '"),
        ):
            with self.subTest(replacement=replacement):
                self.assert_rejected(SINGLE.replace(KEYS[1], release_header + replacement, 1))
        self.assert_rejected(SINGLE.replace("(16821249)", "(16821250)", 1))
        self.assert_rejected(SINGLE.replace("(65)", "(97)"))

    def test_pointer_checks_remain_mandatory(self):
        for log in (
            SINGLE.removeprefix(POINTER),
            SINGLE.replace("135.000000", "125.000000"),
            SINGLE.replace("272 (left)", "273 (right)"),
            SINGLE.replace("state: 0 (released)\n", "state: 1 (pressed)\n", 1),
            SINGLE + "[18: wl_touch] down: unexpected\n",
        ):
            with self.subTest(log=log):
                self.assert_rejected(log)

    def test_stdin_rejects_invalid_utf8(self):
        stream = io.TextIOWrapper(io.BytesIO(SINGLE.encode("utf-8") + b"\xff\n"))
        with patch.object(korean.sys, "stdin", stream), patch.dict(
            korean.os.environ, ENV, clear=True
        ), patch.object(korean.sys, "stderr", io.StringIO()):
            self.assertEqual(korean.main([]), 1)


if __name__ == "__main__":
    unittest.main()
