"""Capture and replay the fixed PRD-670 synthetic IBus scenario."""

import argparse
import json
import os
from pathlib import Path
import re
import stat
import sys
import time

sys.dont_write_bytecode = True
from receive_hangul import unique_object

PREEDIT = tuple(map(chr, (0x314E, 0xD558, 0xD55C)))
MAX_BYTES = 1024
KEYCODES = {"g": 34, "k": 37, "s": 31, "F9": 67, "1": 2, "Escape": 1,
            "BackSpace": 14, "Hangul": 122}


def trace_for(stage, selected):
    return {"synthetic": True, "deviceTest": False, "stage": stage, "cases": [
        {"action": "select", "preedit": list(PREEDIT), "lookup": [selected],
         "commits": [selected]},
        {"action": "cancel", "preedit": list(PREEDIT), "lookup": [selected],
         "commits": []},
    ]}


def is_candidate(value):
    return type(value) is str and len(value) == 1 and 0x4E00 <= ord(value) <= 0x9FFF


def read_trace(stream, stage):
    raw = stream.read(MAX_BYTES + 1)
    if len(raw) > MAX_BYTES:
        raise ValueError("IBus trace exceeds size limit")
    trace = json.loads(raw.decode("utf-8"), object_pairs_hook=unique_object)
    try:
        selected = trace["cases"][0]["commits"][0]
    except (KeyError, IndexError, TypeError) as error:
        raise ValueError("Missing fixed selection") from error
    if (not is_candidate(selected) or trace != trace_for(stage, selected)
            or trace["synthetic"] is not True or trace["deviceTest"] is not False):
        raise ValueError("Trace differs from the fixed IBus scenario")
    return trace


def linux_display():
    display = os.environ.get("DISPLAY", "")
    if sys.platform != "linux" or not re.fullmatch(r":[0-9]+(?:\.[0-9]+)?", display):
        raise ValueError("Run under a dedicated Linux Xvfb display")
    return display


def require_private_bus():
    linux_display()
    root = Path(os.environ.get("RETE_IBUS_SANDBOX", ""))
    if not root.is_absolute() or root.resolve() != root:
        raise ValueError("RETE_IBUS_SANDBOX must be an absolute private directory")
    root_stat = root.stat()
    if root_stat.st_uid != os.getuid() or stat.S_IMODE(root_stat.st_mode) != 0o700:
        raise ValueError("IBus sandbox must be owned by this UID and mode 0700")
    socket = root / "ibus.sock"
    socket_stat = socket.lstat()
    if (os.environ.get("HOME") != str(root)
            or socket_stat.st_uid != os.getuid() or not stat.S_ISSOCK(socket_stat.st_mode)
            or os.environ.get("IBUS_ADDRESS") != f"unix:path={socket}"
            or not os.environ.get("DBUS_SESSION_BUS_ADDRESS", "").startswith("unix:")
            or os.environ.get("GSETTINGS_BACKEND") != "memory"):
        raise ValueError("Private home, IBus socket, session bus and memory settings required")


def capture():
    require_private_bus()
    import gi

    gi.require_version("IBus", "1.0")
    from gi.repository import GLib, IBus

    IBus.init()
    bus = IBus.Bus.new()
    if not bus.is_connected():
        raise RuntimeError("Private IBus daemon is unavailable")
    context = bus.create_input_context("rete-prd-670-synthetic")
    if context is None:
        raise RuntimeError("Could not create the dedicated IBus input context")
    loop = GLib.MainContext.default()
    preedit = ""
    first = None
    commits = []
    forwarded = False
    def update_preedit(_, value, cursor, visible):
        nonlocal preedit
        preedit = value.get_text() if visible else ""

    def lookup(_, table, visible):
        nonlocal first
        first = None
        if visible and table.get_number_of_candidates() and table.get_cursor_pos() == 0:
            first = table.get_candidate(0).get_text()

    def forward_key(*_):
        nonlocal forwarded
        forwarded = True

    context.connect("update-preedit-text", update_preedit)
    context.connect("hide-preedit-text", lambda ctx: update_preedit(ctx, None, 0, False))
    context.connect("update-lookup-table", lookup)
    context.connect("hide-lookup-table", lambda ctx: lookup(ctx, None, False))
    context.connect("commit-text", lambda _, value: commits.append(value.get_text()))
    context.connect("forward-key-event", forward_key)

    def wait(predicate, label):
        deadline = time.monotonic() + 3
        while time.monotonic() < deadline:
            if forwarded:
                raise RuntimeError(f"IBus forwarded a key while waiting for {label}")
            if loop.pending():
                loop.iteration(False)
            elif predicate():
                return
            else:
                time.sleep(0.005)
        raise RuntimeError(f"Timed out waiting for IBus {label}")

    def key(name, predicate=lambda: True, *, handled=True):
        result = context.process_key_event(IBus.keyval_from_name(name), KEYCODES[name], 0)
        if result != handled:
            raise RuntimeError(f"IBus {name} handled={result}, expected {handled}")
        wait(predicate, f"{name} (handled={result})")

    try:
        context.set_capabilities(IBus.Capabilite.PREEDIT_TEXT |
                                 IBus.Capabilite.LOOKUP_TABLE | IBus.Capabilite.FOCUS)
        context.focus_in()
        context.set_engine("hangul")
        def hangul_active():
            engine = context.get_engine()
            return engine is not None and engine.get_name() == "hangul"

        wait(hangul_active, "hangul engine activation")
        key("Hangul", lambda: not preedit and first is None and not commits)
        for selecting in (True, False):
            for name, expected in zip("gks", PREEDIT):
                key(name, lambda: preedit == expected)
            key("F9", lambda: is_candidate(first))
            if selecting:
                selected = first
                key("1", lambda: commits == [selected] and first is None and not preedit)
                unchanged = lambda: commits == [selected] and first is None and not preedit
                key("Hangul", unchanged)
                key("g", unchanged, handled=False)
                key("Hangul", unchanged)
            else:
                if first != selected:
                    raise ValueError("Second lookup did not reproduce the first candidate")
                key("Escape", lambda: first is None)
                for _ in PREEDIT:
                    if not preedit:
                        break
                    previous = preedit
                    key("BackSpace", lambda: preedit != previous)
                if preedit or commits != [selected]:
                    raise ValueError("Cancellation left preedit or committed text")
        return trace_for("ibus", selected)
    finally:
        context.destroy()


def editor(trace):
    import tkinter as tk

    root = tk.Tk(screenName=linux_display())
    try:
        root.withdraw()
        field = tk.Text(root, undo=False, exportselection=False)
        expected = trace["cases"][0]["lookup"][0]
        for case in trace["cases"]:
            for text in case["commits"]:
                field.insert("end", text)
            if field.get("1.0", "end-1c") != expected:
                raise ValueError("Tk content diverged at the case boundary")
        return {"synthetic": True, "deviceTest": False, "matched": True,
                "commits": 1, "text": field.get("1.0", "end-1c")}
    finally:
        root.destroy()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--synthetic", required=True, action="store_true")
    parser.add_argument("mode", choices=("engine", "editor"))
    args = parser.parse_args()
    result = capture() if args.mode == "engine" else editor(read_trace(sys.stdin.buffer, "chrome"))
    print(json.dumps(result, ensure_ascii=True, separators=(",", ":")))


if __name__ == "__main__":
    main()
