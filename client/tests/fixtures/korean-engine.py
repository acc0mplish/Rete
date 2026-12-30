"""Produce or consume the fixed PRD-650 synthetic trace on Linux."""

import argparse
import ctypes
import json
import os
import re
import sys

sys.dont_write_bytecode = True

from receive_hangul import unique_object

# (action, expected preedit, expected commit). The oracle is literal Hangul.
CASES = (
    ("simple-final", (
        ("r", "ㄱ", ""), ("k", "가", ""), ("r", "각", ""), ("flush", "", "각"),
    )),
    ("compound-reassembly", (
        ("e", "ㄷ", ""), ("k", "다", ""), ("f", "달", ""), ("r", "닭", ""),
        ("backspace", "달", ""), ("r", "닭", ""), ("k", "가", "달"),
        ("flush", "", "가"),
    )),
    ("language-switch", (
        ("q", "ㅂ", ""), ("k", "바", ""), ("a", "밤", ""),
        ("english", "", "밤"), ("A", "", "A"), ("korean", "", ""),
        ("g", "ㅎ", ""), ("k", "하", ""), ("s", "한", ""), ("flush", "", "한"),
    )),
    ("cancel", (
        ("c", "ㅊ", ""), ("n", "추", ""), ("l", "취", ""), ("cancel", "", ""),
    )),
)
FINAL = "각달가밤A한"
MAX_BYTES = 4096


def trace_for(stage, cases):
    return {"synthetic": True, "deviceTest": False, "stage": stage, "cases": cases}


def expected_trace(stage):
    return trace_for(stage, [
        {"name": name, "steps": [list(row) for row in steps]} for name, steps in CASES
    ])


def read_trace(stream, stage):
    raw = stream.read(MAX_BYTES + 1)
    if len(raw) > MAX_BYTES:
        raise ValueError("Trace exceeds size limit")
    trace = json.loads(raw.decode("utf-8"), object_pairs_hook=unique_object)
    if (type(trace) is not dict or trace.get("synthetic") is not True
            or trace.get("deviceTest") is not False or trace != expected_trace(stage)):
        raise ValueError("Trace does not match the fixed synthetic steps")
    return trace


def load_engine():
    lib = ctypes.CDLL("libhangul.so.1")
    context = ctypes.c_void_p
    ucs4 = ctypes.POINTER(ctypes.c_uint32)
    for name, result, args in (
        ("hangul_ic_new", context, [ctypes.c_char_p]),
        ("hangul_ic_delete", None, [context]),
        ("hangul_ic_process", ctypes.c_bool, [context, ctypes.c_int]),
        ("hangul_ic_backspace", ctypes.c_bool, [context]),
        ("hangul_ic_reset", None, [context]),
        ("hangul_ic_flush", ucs4, [context]),
        ("hangul_ic_get_preedit_string", ucs4, [context]),
        ("hangul_ic_get_commit_string", ucs4, [context]),
    ):
        function = getattr(lib, name)
        function.restype = result
        function.argtypes = args
    return lib


def decode_ucs4(pointer):
    for end in range(32):
        if pointer[end] == 0:
            return "".join(chr(pointer[index]) for index in range(end))
    raise ValueError("Unexpected libhangul string length")


def engine_trace():
    if sys.platform != "linux":
        raise ValueError("libhangul capture requires Linux")
    lib = load_engine()
    cases = []
    for name, steps in CASES:
        context = lib.hangul_ic_new(b"2")
        if not context:
            raise RuntimeError("Could not create libhangul 2-set context")
        rows = []
        korean = True
        try:
            for action, expected_preedit, expected_commit in steps:
                commit = ""
                if action in ("flush", "english"):
                    commit = decode_ucs4(lib.hangul_ic_flush(context))
                    korean = action == "flush"
                elif action in ("cancel", "korean"):
                    lib.hangul_ic_reset(context)
                    korean = True
                elif not korean:
                    commit = action
                else:
                    handled = (lib.hangul_ic_backspace(context) if action == "backspace"
                               else lib.hangul_ic_process(context, ord(action)))
                    if not handled:
                        raise ValueError(f"{name}: libhangul rejected {action!r}")
                    commit = decode_ucs4(lib.hangul_ic_get_commit_string(context))
                preedit = decode_ucs4(lib.hangul_ic_get_preedit_string(context))
                if (preedit, commit) != (expected_preedit, expected_commit):
                    raise ValueError(f"{name} step {len(rows) + 1}: "
                                     f"expected {(expected_preedit, expected_commit)!r}, "
                                     f"got {(preedit, commit)!r}")
                rows.append([action, preedit, commit])
        finally:
            lib.hangul_ic_delete(context)
        cases.append({"name": name, "steps": rows})
    return trace_for("libhangul", cases)


def editor_report(trace):
    if trace != expected_trace("chrome"):
        raise ValueError("Editor requires the checked Chrome trace")
    display = os.environ.get("DISPLAY", "")
    if sys.platform != "linux" or not re.fullmatch(r":[0-9]+(?:\.[0-9]+)?", display):
        raise ValueError("A local isolated Linux Xvfb display is required")
    import tkinter as tk

    root = tk.Tk(screenName=display)
    try:
        root.withdraw()
        editor = tk.Text(root, undo=False, exportselection=False)
        count = 0
        for case in trace["cases"]:
            for _, _, commit in case["steps"]:
                if commit:
                    editor.insert("end", commit)
                    count += 1
                if editor.get("1.0", "end-1c") != FINAL[:count]:
                    raise ValueError("Editor content diverged at a fixed step")
        text = editor.get("1.0", "end-1c")
        if text != FINAL:
            raise ValueError("Editor final text differs from the fixed literal")
        return {"synthetic": True, "deviceTest": False, "matched": True,
                "commits": count, "text": text}
    finally:
        root.destroy()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--synthetic", required=True, action="store_true")
    parser.add_argument("mode", choices=("engine", "editor"))
    args = parser.parse_args()
    try:
        result = (engine_trace() if args.mode == "engine"
                  else editor_report(read_trace(sys.stdin.buffer, "chrome")))
    except (ValueError, OSError, RecursionError) as error:
        parser.error(str(error))
    print(json.dumps(result, ensure_ascii=True, separators=(",", ":")))


if __name__ == "__main__":
    main()
