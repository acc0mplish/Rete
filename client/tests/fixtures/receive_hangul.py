"""Replay only the fixed synthetic RemoteInput trace in an isolated Tk editor."""

import argparse
import json
import os
import re
import sys

MAX_TRACE_BYTES = 4096
EXPECTED = {
    "synthetic": True,
    "deviceTest": False,
    "cases": [
        {"name": "cdp-composition", "texts": ["한"]},
        {"name": "candidate", "texts": ["글"]},
        {"name": "duplicate-consecutive", "texts": ["솔", "가", "가"]},
        {"name": "switch", "texts": ["A", "밤"]},
        {"name": "cancellation", "texts": []},
        {"name": "syllable-final", "texts": ["각", "닭"]},
    ],
}


def validate_trace(trace):
    if (type(trace) is not dict or trace.get("synthetic") is not True
            or trace.get("deviceTest") is not False or trace != EXPECTED):
        raise ValueError("Trace does not match the fixed synthetic cases")


def unique_object(pairs):
    result = {}
    for key, value in pairs:
        if key in result:
            raise ValueError("Duplicate JSON field")
        result[key] = value
    return result


def read_trace(stream):
    raw = stream.read(MAX_TRACE_BYTES + 1)
    if len(raw) > MAX_TRACE_BYTES:
        raise ValueError("Trace exceeds size limit")
    trace = json.loads(raw.decode("utf-8"), object_pairs_hook=unique_object)
    validate_trace(trace)
    return trace


def compare_editor(trace):
    validate_trace(trace)
    display = os.environ.get("DISPLAY", "")
    if sys.platform != "linux" or not re.fullmatch(r":[0-9]+(?:\.[0-9]+)?", display):
        raise ValueError("A local isolated Linux Xvfb display is required")

    import tkinter as tk

    root = tk.Tk(screenName=display)
    try:
        root.withdraw()
        editor = tk.Text(root, undo=False, exportselection=False)
        model = ""
        count = 0
        report = []
        for case in trace["cases"]:
            for text in case["texts"]:
                model += text
                editor.insert("end", text)
                count += 1
                if editor.get("1.0", "end-1c") != model:
                    raise ValueError("Editor content diverged after insertion")
            if editor.get("1.0", "end-1c") != model:
                raise ValueError("Editor content diverged at case boundary")
            report.append({"name": case["name"], "commits": len(case["texts"])})
        return {"synthetic": True, "deviceTest": False, "matched": True,
                "cases": report, "commits": count, "text": model}
    finally:
        root.destroy()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--synthetic", action="store_true",
                        help="opt in to fixed replay on your isolated Linux Xvfb")
    if not parser.parse_args().synthetic:
        parser.error("--synthetic is required")
    try:
        trace = read_trace(sys.stdin.buffer)
    except (ValueError, RecursionError):
        parser.error("Invalid fixed synthetic trace")
    print(json.dumps(compare_editor(trace), ensure_ascii=True, separators=(",", ":")))


if __name__ == "__main__":
    main()
