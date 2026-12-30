"""Offline schema checks for the synthetic IBus interchange."""

from copy import deepcopy
import io
import json
from pathlib import Path
import runpy
import sys
import unittest

sys.dont_write_bytecode = True
fixture = runpy.run_path(str(Path(__file__).with_name("korean-ibus.py")))
read_trace = fixture["read_trace"]

SAMPLE = {
    "synthetic": True, "deviceTest": False, "stage": "ibus", "cases": [
        {"action": "select", "preedit": ["\u314e", "\ud558", "\ud55c"],
         "lookup": ["\u97d3"], "commits": ["\u97d3"]},
        {"action": "cancel", "preedit": ["\u314e", "\ud558", "\ud55c"],
         "lookup": ["\u97d3"], "commits": []},
    ],
}


def stream(value):
    return io.BytesIO(json.dumps(value).encode("ascii"))


class TraceTest(unittest.TestCase):
    def test_stages(self):
        for stage in ("ibus", "chrome"):
            with self.subTest(stage=stage):
                trace = {**SAMPLE, "stage": stage}
                self.assertEqual(read_trace(stream(trace), stage), trace)
        with self.assertRaises(ValueError):
            read_trace(stream(SAMPLE), "chrome")

    def test_case_and_flag_mutations(self):
        for case, field, value in (
            (0, "preedit", []),
            (0, "lookup", []),
            (0, "commits", ["A"]),
            (0, "commits", ["\u9650"]),
            (1, "lookup", ["\u9650"]),
            (1, "commits", ["\u97d3"]),
            (1, "action", "select"),
        ):
            with self.subTest(case=case, field=field, value=value):
                trace = deepcopy(SAMPLE)
                trace["cases"][case][field] = value
                with self.assertRaises(ValueError):
                    read_trace(stream(trace), "ibus")
        for field, value in (("synthetic", 1), ("deviceTest", 0), ("extra", None)):
            with self.subTest(field=field), self.assertRaises(ValueError):
                read_trace(stream({**SAMPLE, field: value}), "ibus")

    def test_duplicate_and_oversized(self):
        duplicate = stream(SAMPLE).getvalue().replace(b"{", b'{"stage":"ibus",', 1)
        for raw in (duplicate, b" " * 1025, b"\xff", b"[]"):
            with self.subTest(raw=raw[:30]), self.assertRaises(ValueError):
                read_trace(io.BytesIO(raw), "ibus")


if __name__ == "__main__":
    unittest.main()
