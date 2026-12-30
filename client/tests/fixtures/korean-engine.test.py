"""Linux libhangul integration and fixed-trace parser regression checks."""

import io
import json
import runpy
import sys
import unittest
from pathlib import Path

sys.dont_write_bytecode = True
sys.path.insert(0, str(Path(__file__).resolve().parent))
ENGINE = runpy.run_path(str(Path(__file__).with_name("korean-engine.py")))


class KoreanEngineTest(unittest.TestCase):
    def test_native_engine(self):
        trace = ENGINE["engine_trace"]()
        self.assertEqual(trace, ENGINE["expected_trace"]("libhangul"))
        final = "".join(commit for case in trace["cases"] for _, _, commit in case["steps"])
        self.assertEqual(final, "각달가밤A한")

    def test_exact_trace_round_trip(self):
        for stage in ("libhangul", "chrome"):
            with self.subTest(stage=stage):
                trace = ENGINE["expected_trace"](stage)
                raw = json.dumps(trace).encode()
                self.assertEqual(ENGINE["read_trace"](io.BytesIO(raw), stage), trace)

    def test_rejects_modified_traces(self):
        def changed(mutation):
            trace = ENGINE["expected_trace"]("libhangul")
            mutation(trace)
            return json.dumps(trace).encode()

        def replace_step(trace, column, value):
            trace["cases"][0]["steps"][0][column] = value

        def add_cancel_commit(trace):
            trace["cases"][-1]["steps"][-1][2] = "취"

        inputs = {
            "duplicate": b'{"synthetic": true, "synthetic": true}',
            "oversized": b" " * (ENGINE["MAX_BYTES"] + 1),
            "invalid UTF-8": b"\xff",
            "arbitrary key": changed(lambda trace: replace_step(trace, 0, "x")),
            "arbitrary preedit": changed(lambda trace: replace_step(trace, 1, "x")),
            "injected cancel commit": changed(add_cancel_commit),
            "wrong stage": changed(lambda trace: trace.update(stage="chrome")),
            "wrong order": changed(lambda trace: trace["cases"].reverse()),
            "extra field": changed(lambda trace: trace.update(extra=True)),
            "numeric booleans": changed(lambda trace: trace.update(deviceTest=0, synthetic=1)),
        }
        for label, raw in inputs.items():
            with self.subTest(label=label), self.assertRaises(ValueError):
                ENGINE["read_trace"](io.BytesIO(raw), "libhangul")


if __name__ == "__main__":
    unittest.main()
