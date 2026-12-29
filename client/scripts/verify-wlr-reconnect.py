#!/usr/bin/env python3
"""Verify a single left click in the isolated wev process's stdout."""

import io
import math
import os
import re
import sys
from decimal import Decimal


NORMALIZED = re.compile(r"[0-9]+\.[0-9]+")
NUMBER = r"-?[0-9]+(?:\.[0-9]+)?"
POSITION = rf"x, y: ({NUMBER}), ({NUMBER})"
POINTER = re.compile(r"^\s*(?:\[([0-9]+):\s*)?wl_pointer\]\s*(.*)$")
MOTION = re.compile(rf"motion: time: [0-9]+; {POSITION}")
BUTTON = re.compile(
    r"button: serial: [0-9]+; time: [0-9]+; button: 272 \(left\), "
    r"state: (1 \(pressed\)|0 \(released\))"
)
ENTER = re.compile(rf"enter: serial: [0-9]+; surface: ([0-9]+), {POSITION}")
LEAVE = re.compile(r"leave: (?:serial: [0-9]+; )?surface: ([0-9]+)")
OTHER_INPUT = re.compile(
    r"\b(?:wl_touch|zwp_tablet_tool_v2|zwp_pointer_gesture_\w+_v1)\]"
    r"|\bwl_keyboard\]\s*key\b"
)


class InvalidFixture(ValueError):
    pass


def normalized_coordinate(value, minimum, maximum):
    if not NORMALIZED.fullmatch(value):
        raise InvalidFixture()
    number = Decimal(value)
    if not Decimal(minimum) <= number <= Decimal(maximum):
        raise InvalidFixture()
    return number


def expected_position(x, y):
    return (
        round(539 * normalized_coordinate(x, "0.24", "0.26")),
        round(959 * normalized_coordinate(y, "0.74", "0.76")),
    )


def verify(lines, expected):
    observers = {}
    for line in lines:
        if OTHER_INPUT.search(line):
            raise InvalidFixture()
        event = POINTER.fullmatch(line.rstrip())
        if event is None:
            if "wl_pointer]" in line:
                raise InvalidFixture()
            continue
        object_id, payload = event.groups()
        if object_id and object_id.startswith("0"):
            raise InvalidFixture()
        events = observers.setdefault(object_id, [])
        if len(observers) > 2 or (len(observers) == 2 and None in observers):
            raise InvalidFixture()
        if payload != "frame":
            if len(events) >= 5:
                raise InvalidFixture()
            events.append(payload)

    if not observers:
        raise InvalidFixture()
    reference = None
    for events in observers.values():
        surface = None
        if events and (enter := ENTER.fullmatch(events[0])):
            surface = enter[1]
            events.pop(0)
        if len(observers) == 2 and surface is None:
            raise InvalidFixture()
        if events and (leave := LEAVE.fullmatch(events[-1])):
            if surface != leave[1]:
                raise InvalidFixture()
            events.pop()
        if len(events) != 3:
            raise InvalidFixture()
        move = MOTION.fullmatch(events[0])
        press, release = map(BUTTON.fullmatch, events[1:])
        if not move or not press or not release:
            raise InvalidFixture()
        if press[1] != "1 (pressed)" or release[1] != "0 (released)":
            raise InvalidFixture()
        # Compare full payloads, including timestamps and both button serials.
        if reference is not None and reference != (surface, events):
            raise InvalidFixture()
        reference = (surface, events)

    motion = tuple(float(value) for value in move.groups())
    if any(not math.isfinite(v) or abs(v - t) > 2 for v, t in zip(motion, expected)):
        raise InvalidFixture()
    return motion


def self_test():
    prefix = "[14:     wl_pointer] "
    motion = prefix + "motion: time: 0; x, y: 135.000000, 719.000000\n"
    button = prefix + "button: serial: 25; time: 1; button: 272 (left), state: "
    press = button + "1 (pressed)\n"
    release = button + "0 (released)\n"
    enter = prefix + "enter: serial: 24; surface: 3, x, y: 0.000000, 0.000000\n"
    frame = prefix + "frame\n"
    leave = prefix + "leave: serial: 26; surface: 3\n"
    plain_leave = "[14:      wl_pointer] leave: surface: 3\n"
    valid = motion + press + release
    expected = expected_position("0.25", "0.75")

    def other(event):
        return event.replace("[14:", "[13:").replace("serial: 24", "serial: 23")

    up = release.replace("serial: 25", "serial: 26").replace("time: 1", "time: 2")
    mirrored = enter + frame + other(enter + frame) + "".join(
        other(event) + event + other(frame) + frame for event in (motion, press, up)
    )
    for log in (valid, enter + motion + frame + press + frame + release + frame + leave,
                mirrored, mirrored + other(leave) + frame + leave,
                mirrored + other(plain_leave) + frame + plain_leave):
        if verify(io.StringIO(log), expected) != (135, 719):
            raise InvalidFixture()

    for log in (
        "", motion, motion + press, press + release, motion + release + press,
        valid + release, motion + press + press + release, motion + valid,
        valid.replace("135.000000", "132.000000"),
        valid.replace("719.000000", "nan"),
        valid.replace("272 (left)", "273 (right)"),
        motion + press + release.replace("[14:", "[15:"),
        enter + enter.replace("surface: 3", "surface: 4") + valid,
        enter + motion + leave + press + release,
        valid + "[15: wl_keyboard] key: synthetic input\n",
        valid + prefix + "axis: synthetic input\n",
        mirrored + other(up), mirrored + other(valid),
        mirrored.replace("[13:", "[14:"), mirrored.replace("[13:", "[014:"),
        mirrored.replace("[13:     ", ""), mirrored + "[15: wl_pointer] frame\n",
        mirrored + other(leave).replace("surface: 3", "surface: 4"),
        mirrored + other(plain_leave).replace("surface: 3", "surface: 4") + plain_leave,
        mirrored.replace(other(up), "") + other(plain_leave) + plain_leave,
        valid + plain_leave, mirrored + leave.replace("26;", "26"),
        mirrored + plain_leave.replace("3\n", "3; extra\n"),
        mirrored + (enter + valid).replace("[14:", "[15:"),
        mirrored.replace(other(enter), ""), valid + other(valid),
        mirrored.replace(other(enter), other(enter).replace("surface: 3", "surface: 4")),
        mirrored.replace(other(motion), other(motion).replace("135.", "136.")),
        mirrored.replace(other(motion), other(motion).replace("time: 0", "time: 2")),
        mirrored.replace(other(press), other(press).replace("serial: 25", "serial: 27")),
        mirrored.replace(other(up), other(up).replace("serial: 26", "serial: 28")),
        mirrored.replace(other(up), other(up).replace("time: 2", "time: 3")),
        mirrored.replace(other(up), other(up).replace("0 (released)", "1 (pressed)")),
        mirrored.replace(other(up), ""), mirrored.replace(other(press), ""),
        enter + other(enter) + motion + press + other(release),
        mirrored + other(prefix) + "axis: synthetic input\n",
        mirrored + "[15: wl_keyboard] key: synthetic input\n",
    ):
        try:
            verify(io.StringIO(log), expected)
        except InvalidFixture:
            continue
        raise InvalidFixture()

    for x, y in (
        ("", "0.75"), ("NaN", "0.75"), ("0.25", "inf"), ("2.5e-1", "0.75"),
        ("0.25 ", "0.75"), ("0.23999", "0.75"), ("0.25", "0.76001"),
    ):
        try:
            expected_position(x, y)
        except InvalidFixture:
            continue
        raise InvalidFixture()


def main(args):
    try:
        if args == ["--self-test"]:
            self_test()
        elif not args:
            expected = expected_position(
                os.environ.get("RETE_TEST_CLICK_X", ""),
                os.environ.get("RETE_TEST_CLICK_Y", ""),
            )
            x, y = verify(sys.stdin, expected)
            print(f"motion=1 press=1 release=1 x={x:.6f} y={y:.6f}")
        else:
            raise InvalidFixture()
    except (InvalidFixture, OSError, UnicodeError):
        print("wev verification failed", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
