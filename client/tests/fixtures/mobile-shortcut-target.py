"""Replay two fixed mobile shortcut records in a disposable Linux Tk session."""

import argparse
import os
from pathlib import Path
import re
import stat
import sys


PLATFORMS = ("android", "ios")
RECORDS = tuple(
    f"RETE_MOBILE_SHORTCUT_V1 {platform} 1 AltLeft+ KeyA+ KeyA- AltLeft-\n".encode("ascii")
    for platform in PLATFORMS
)
EXPECTED = b"".join(RECORDS)
TRANSITIONS = {
    "AltLeft+": "<<AltLeftDown>>",
    "AltLeft-": "<<AltLeftUp>>",
    "KeyA+": "<<KeyADown>>",
    "KeyA-": "<<KeyAUp>>",
}
SELECT_ALL = "<<FixtureAltA>>"


def read_records(stream):
    raw = stream.read(len(EXPECTED) + 1)
    if len(raw) > len(EXPECTED):
        raise ValueError("Shortcut stream exceeds the byte limit")
    if raw != EXPECTED:
        raise ValueError("Expected fixed Android then iOS records for editor 1")
    records = []
    for line in raw.decode("ascii").splitlines():
        _, platform, editor, *transitions = line.split(" ")
        records.append((platform, int(editor), tuple(transitions)))
    return tuple(records)


def require_isolation():
    if sys.platform != "linux" or not os.getuid() or not os.geteuid():
        raise ValueError("Non-root Linux required")
    interfaces = Path("/proc/net/dev").read_text().splitlines()[2:]
    if [line.split(":", 1)[0].strip() for line in interfaces] != ["lo"]:
        raise ValueError("Loopback-only network namespace required")

    display = os.environ.get("DISPLAY", "")
    if not re.fullmatch(r":[0-9]{1,5}", display):
        raise ValueError("Local Xvfb DISPLAY required")
    sandbox = Path(os.environ.get("HOME", ""))
    authority = Path(os.environ.get("XAUTHORITY", ""))
    if (not sandbox.is_absolute() or sandbox.resolve() != sandbox
            or not authority.is_absolute() or authority.resolve() != authority
            or sandbox not in authority.parents):
        raise ValueError("Private HOME and Xauthority required")
    home_info, auth_info = sandbox.stat(), authority.stat()
    if (home_info.st_uid != os.getuid() or not stat.S_ISDIR(home_info.st_mode)
            or stat.S_IMODE(home_info.st_mode) != 0o700
            or auth_info.st_uid != os.getuid() or not stat.S_ISREG(auth_info.st_mode)
            or stat.S_IMODE(auth_info.st_mode) != 0o600):
        raise ValueError("Unexpected HOME or Xauthority ownership or mode")

    pid = Path(f"/tmp/.X{display[1:]}-lock").read_text().strip()
    if not re.fullmatch(r"[1-9][0-9]*", pid):
        raise ValueError("Invalid Xvfb lock")
    process = Path("/proc") / pid
    arguments = (process / "cmdline").read_bytes().split(b"\0")
    argument_pairs = list(zip(arguments, arguments[1:]))
    if (process.stat().st_uid != os.getuid()
            or (process / "exe").resolve(strict=True) != Path("/usr/bin/Xvfb")
            or arguments[1:2] != [display.encode("ascii")]
            or (b"-nolisten", b"tcp") not in argument_pairs
            or (b"-listen", b"tcp") in argument_pairs
            or arguments.count(b"-auth") != 1
            or (b"-auth", os.fsencode(authority)) not in argument_pairs
            or b"-ac" in arguments):
        raise ValueError("Expected dedicated Xvfb with TCP disabled and private Xauthority")
    return display


def editor_state(editor):
    return (
        editor.get("1.0", "end-1c"),
        editor.index("insert"),
        tuple(map(str, editor.tag_ranges("sel"))),
        editor.edit_modified(),
    )


def replay(records):
    display = require_isolation()
    import tkinter as tk

    root = tk.Tk(screenName=display)
    try:
        root.withdraw()
        editors = {
            number: tk.Text(tk.Frame(root, name=f"pane{number}"), name="editor",
                            exportselection=False)
            for number in (1, 2)
        }
        for number, editor in editors.items():
            editor.insert("1.0", f"Synthetic editor {number}")
            editor.edit_modified(False)
            editor.bindtags((str(editor),))

        # Map only the receiving application widgets. Virtual events do not need focus.
        for editor in editors.values():
            editor.master.pack()
            editor.pack()
        root.deiconify()
        root.update()

        for platform, editor_id, transitions in records:
            target = editors[editor_id]
            other = editors[3 - editor_id]
            calls = []
            trail = []
            held = set()
            other_before = editor_state(other)
            target.tag_remove("sel", "1.0", "end")
            target_before = editor_state(target)

            def select_all(event):
                calls.append(event.widget)
                event.widget.tag_add("sel", "1.0", "end-1c")

            def receive(event, transition):
                trail.append((event.widget, transition))
                key, direction = transition[:-1], transition[-1]
                if direction == "+":
                    if key == "KeyA" and held == {"AltLeft"}:
                        event.widget.event_generate(SELECT_ALL, when="now")
                    held.add(key)
                else:
                    held.remove(key)

            for editor in editors.values():
                editor.bind(SELECT_ALL, select_all)
                for transition, sequence in TRANSITIONS.items():
                    editor.bind(sequence, lambda event, token=transition: receive(event, token))

            for transition in transitions:
                target.event_generate(TRANSITIONS[transition], when="now")

            expected_target = (
                target_before[0], target_before[1],
                ("1.0", target.index("end-1c")), target_before[3],
            )
            if (trail != [(target, transition) for transition in transitions]
                    or calls != [target] or held
                    or editor_state(target) != expected_target
                    or editor_state(other) != other_before):
                raise RuntimeError(f"{platform}: shortcut delivery diverged")
    finally:
        root.destroy()


def run(stream):
    records = read_records(stream)
    replay(records)
    return records


def main():
    parser = argparse.ArgumentParser(description=__doc__, allow_abbrev=False)
    if sys.argv[1:] != ["--synthetic"]:
        parser.error("expected exactly --synthetic")
    try:
        records = run(sys.stdin.buffer)
    except (OSError, ValueError, RuntimeError) as error:
        parser.exit(1, f"{parser.prog}: {error}\n")
    for platform, editor_id, _ in records:
        print(f"{platform} editor={editor_id} selections=1 held=0 other=untouched")


if __name__ == "__main__":
    main()
