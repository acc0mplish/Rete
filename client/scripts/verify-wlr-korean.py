#!/usr/bin/env python3
"""Verify PRD-356 keyboard and pointer output from the isolated wev fixture."""

import importlib.util
import json
import os
from pathlib import Path
import re
import sys


def load_pointer_verifier():
    path = Path(__file__).with_name("verify-wlr-reconnect.py")
    spec = importlib.util.spec_from_file_location("verify_wlr_reconnect", path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


pointer = load_pointer_verifier()
InvalidFixture = pointer.InvalidFixture
COMMITS = tuple("\uac01\ub2ed\ud55c\u97d3A\uae00\ud55c\ud55c")
KEYBOARD = re.compile(r"\s*(?:\[([1-9][0-9]*):\s*)?wl_keyboard\]\s*(.*)")
KEY = re.compile(
    r"key: serial: [0-9]+; time: ([0-9]+); key: ([0-9]+); "
    r"state: (1 \(pressed\)|0 \(released\))"
)
SYMBOL = re.compile(r"\s+sym: \S+\s+\(([0-9]+)\), utf8: '([^']*)'")
SYMBOL_START = re.compile(r"\s*(?:sym|utf8)\b")


def expected_commits(raw):
    try:
        commits = json.loads(raw)
    except (TypeError, ValueError, RecursionError) as error:
        raise InvalidFixture() from error
    if commits != list(COMMITS):
        raise InvalidFixture()
    return COMMITS


def keyboard_events(lines, commits):
    observers = {}
    pending = None
    remaining = []
    for line in lines:
        record = line.removesuffix("\n")
        if pending is not None:
            symbol = SYMBOL.fullmatch(record)
            if symbol is None:
                raise InvalidFixture()
            events, time, code, state = pending
            index, release = divmod(len(events), 2)
            char = commits[index]
            keysym = ord(char) if char.isascii() else 0x01000000 | ord(char)
            expected_utf8 = "" if release else char
            if symbol[1] != str(keysym) or symbol[2] != expected_utf8:
                raise InvalidFixture()
            if release and code != events[-1][1]:
                raise InvalidFixture()
            events.append((time, code, state))
            pending = None
            continue

        keyboard = KEYBOARD.fullmatch(record)
        if keyboard is None:
            if "wl_keyboard]" in record or SYMBOL_START.match(record):
                raise InvalidFixture()
            remaining.append(line)
            continue

        observer, payload = keyboard.groups()
        events = observers.setdefault(observer, [])
        if len(observers) > 2 or (len(observers) == 2 and None in observers):
            raise InvalidFixture()
        key = KEY.fullmatch(payload)
        if key is None:
            if not re.match(r"(?:keymap|enter|leave|modifiers|repeat_info):", payload):
                raise InvalidFixture()
            remaining.append(line)
            continue

        time, code, state = key.groups()
        if len(events) >= 2 * len(commits):
            raise InvalidFixture()
        expected_state = "0 (released)" if len(events) % 2 else "1 (pressed)"
        if state != expected_state:
            raise InvalidFixture()
        pending = (events, time, code, state)

    if pending is not None or not observers:
        raise InvalidFixture()
    reference = None
    for events in observers.values():
        if len(events) != 2 * len(commits):
            raise InvalidFixture()
        # Observer serials may differ, but each sees the same key transitions.
        if reference is not None and events != reference:
            raise InvalidFixture()
        reference = events
    return remaining


def verify(lines, environ):
    commits = expected_commits(environ.get("RETE_TEST_IME_COMMITS"))
    position = pointer.expected_position(
        environ.get("RETE_TEST_CLICK_X", ""),
        environ.get("RETE_TEST_CLICK_Y", ""),
    )
    return pointer.verify(keyboard_events(lines, commits), position)


def main(args):
    try:
        if args:
            raise InvalidFixture()
        lines = (line.decode("utf-8", errors="strict") for line in sys.stdin.buffer)
        x, y = verify(lines, os.environ)
    except (InvalidFixture, OSError, UnicodeError):
        print("wev keyboard or pointer verification failed", file=sys.stderr)
        return 1
    print(f"motion=1 press=1 release=1 x={x:.6f} y={y:.6f}")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
