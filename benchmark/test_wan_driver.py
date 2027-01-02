from __future__ import annotations

import asyncio
import copy
import hashlib
import importlib.util
import os
import shutil
import sys
import tempfile
import types
import unittest
from unittest import mock


def _load_wan_driver():
    saved = {
        name: sys.modules.get(name)
        for name in ("playwright", "playwright.async_api")
    }
    playwright = types.ModuleType("playwright")
    async_api = types.ModuleType("playwright.async_api")

    def async_playwright():
        raise AssertionError("Playwright must not be launched in these tests")

    async_api.async_playwright = async_playwright
    playwright.async_api = async_api
    sys.modules["playwright"] = playwright
    sys.modules["playwright.async_api"] = async_api
    try:
        path = os.path.join(
            os.path.dirname(os.path.abspath(__file__)), "wan_driver.py"
        )
        spec = importlib.util.spec_from_file_location(
            "wan_driver_under_test", path
        )
        if spec is None or spec.loader is None:
            raise RuntimeError("cannot load wan_driver")
        module = importlib.util.module_from_spec(spec)
        previous = sys.modules.get("wan_driver_under_test")
        sys.modules["wan_driver_under_test"] = module
        try:
            spec.loader.exec_module(module)
        finally:
            if previous is None:
                sys.modules.pop("wan_driver_under_test", None)
            else:
                sys.modules["wan_driver_under_test"] = previous
        return module
    finally:
        for name, previous in saved.items():
            if previous is None:
                sys.modules.pop(name, None)
            else:
                sys.modules[name] = previous


WAN = _load_wan_driver()

INCOMPLETE = b"probe incomplete: 117 frames were never delivered"
MISSING_CLOSE = (
    b"controller session did not report Closed after host close"
)
FALSE_FAILED_LINES = (
    b"not FAILED\n",
    b" FAILED \n",
    b"FAILED \n",
    b" FAILED\n",
    b"prefix FAILED suffix\n",
    b"prefix FAILED\n",
    b"FAILED extra\n",
    b"xFAILEDx\n",
)


class _FakeStdout:
    def __init__(self, chunks):
        self._chunks = list(chunks)

    async def read(self, _size=-1):
        if not self._chunks:
            return b""
        return self._chunks.pop(0)


class _FakeChild:
    def __init__(self, chunks):
        self.stdout = _FakeStdout(chunks)
        self.stderr = None
        self.stdin = None
        self.returncode = None


def _options():
    return WAN.Options(
        binary="rete_server-0123456789abcdef",
        binary_sha256="0" * 64,
        output="wan-output.json",
        scene="static",
        route="direct",
        profile=0,
        seed=1,
    )


def _parser_state(driver):
    return {
        "ready_seen": driver.ready_seen,
        "ready_event": driver.ready_event.is_set(),
        "complete_seen": driver.complete_seen,
        "expected_lengths": list(driver.expected_lengths),
        "expected_keys": list(driver.expected_keys),
        "receipts": list(driver.receipts),
        "legs": list(driver.legs),
        "test_summary": driver.test_summary,
        "rows": copy.deepcopy(driver.rows),
        "cadence": copy.deepcopy(driver.cadence),
        "error_detail": copy.deepcopy(driver.error_detail),
        "_last_counts": dict(driver._last_counts),
        "_running_test_seen": getattr(
            driver, "_running_test_seen", None
        ),
        "_test_ok_seen": getattr(driver, "_test_ok_seen", None),
        "stdin_closed": driver.stdin_closed,
        "scene_stopped": driver.scene_stopped,
    }


class WanDriverDiagnosticsTests(unittest.TestCase):
    def _run_stdout(self, driver, chunks):
        driver.child = _FakeChild(chunks)
        asyncio.run(asyncio.wait_for(driver._read_stdout(), 1.0))

    def _assert_error(self, driver, stage, code):
        self.assertIsNotNone(driver.error)
        self.assertEqual((driver.error.stage, driver.error.code), (stage, code))

    def _classify_stderr(self, sample):
        driver = WAN.WanDriver(_options())
        driver._stderr_sample = bytearray(sample)
        driver._classify_stderr()
        return driver._stderr_probe_category

    def test_set_error_keeps_first_error(self):
        driver = WAN.WanDriver(_options())
        driver._set_error("child", "nonzero_exit")
        driver._set_error("protocol", "stderr_output")
        driver._set_error("cleanup", "child_not_exited")
        driver._stderr_sample = bytearray(b"stdout writer failed")
        driver._classify_stderr()
        self.assertEqual(driver._stderr_probe_category, "transport")
        self._assert_error(driver, "child", "nonzero_exit")

    def test_failed_split_across_chunks_survives_preset_errors(self):
        for stage, code in (
            ("child", "nonzero_exit"),
            ("protocol", "stderr_output"),
        ):
            for chunks in (
                [b"diagnostic line\nFAI", b"LED\n"],
                [b"diagnostic line\n", b"FAI", b"LED", b"\n"],
            ):
                with self.subTest(error=code, chunks=len(chunks)):
                    driver = WAN.WanDriver(_options())
                    driver._set_error(stage, code)
                    self._run_stdout(driver, chunks)
                    self.assertEqual(
                        driver._stdout_probe_category,
                        WAN.RUST_HARNESS_CATEGORY,
                    )
                    self._assert_error(driver, stage, code)

    def test_failed_after_unexpected_line_in_same_chunk(self):
        driver = WAN.WanDriver(_options())
        driver.ready_seen = True
        before = _parser_state(driver)
        self._run_stdout(driver, [b"unexpected line\nFAILED\n"])
        self._assert_error(driver, "protocol", "unexpected_output")
        self.assertEqual(
            driver._stdout_probe_category, WAN.RUST_HARNESS_CATEGORY
        )
        self.assertEqual(_parser_state(driver), before)

    def test_non_standalone_failed_is_not_trusted(self):
        for preset in (True, False):
            for line in FALSE_FAILED_LINES:
                with self.subTest(preset=preset, line=line):
                    driver = WAN.WanDriver(_options())
                    if preset:
                        driver._set_error("child", "nonzero_exit")
                    else:
                        driver.ready_seen = True
                    before = _parser_state(driver)
                    self._run_stdout(driver, [line])
                    self.assertIsNone(driver._stdout_probe_category)
                    if preset:
                        self._assert_error(
                            driver, "child", "nonzero_exit"
                        )
                    self.assertEqual(_parser_state(driver), before)

    def test_no_wan_parser_state_mutation_after_error(self):
        driver = WAN.WanDriver(_options())
        driver._set_error("protocol", "stderr_output")
        before = _parser_state(driver)
        self._run_stdout(
            driver,
            [
                b"WAN_READY\n",
                b"WAN_FRAME,0,1,1,1,2,3\n",
                b"WAN_COMPLETE\n",
                b"test result: ok. 1 passed; 0 failed; 0 ignored; "
                b"0 measured; 0 filtered out; finished in 0.01s\n",
                b"FAI",
                b"LED\n",
            ],
        )
        self.assertEqual(
            driver._stdout_probe_category, WAN.RUST_HARNESS_CATEGORY
        )
        self._assert_error(driver, "protocol", "stderr_output")
        self.assertEqual(_parser_state(driver), before)

    def test_rust_transport_diagnostic_beats_incomplete_and_close(self):
        sample = (
            b"malformed video packet header; "
            + INCOMPLETE
            + b"; "
            + MISSING_CLOSE
        )
        self.assertEqual(self._classify_stderr(sample), "transport")
        self.assertEqual(self._classify_stderr(MISSING_CLOSE), "closed")

    def test_stdout_writer_failure_is_transport(self):
        self.assertEqual(
            self._classify_stderr(b"stdout writer failed"), "transport"
        )
        sample = (
            b"stdout writer failed; " + INCOMPLETE + b"; " + MISSING_CLOSE
        )
        self.assertEqual(self._classify_stderr(sample), "transport")

    def test_stdout_writer_deadline_is_cleanup(self):
        message = b"stdout writer did not finish within the deadline"
        self.assertEqual(self._classify_stderr(message), "cleanup")
        sample = message + b"; " + INCOMPLETE + b"; " + MISSING_CLOSE
        self.assertEqual(self._classify_stderr(sample), "cleanup")

    def test_failed_after_summary_rejects_and_preserves_category(self):
        driver = WAN.WanDriver(_options())
        driver.ready_seen = True
        driver.complete_seen = True
        driver.test_summary = (1, 0, 0, 0, 0)
        before = _parser_state(driver)
        self._run_stdout(driver, [b"FAILED\n"])
        self._assert_error(driver, "protocol", "line_after_summary")
        self.assertEqual(
            driver._stdout_probe_category, WAN.RUST_HARNESS_CATEGORY
        )
        self.assertEqual(_parser_state(driver), before)

    def test_oversized_summary_count_is_malformed_with_category(self):
        summary = (
            b"test result: ok. "
            + b"9" * 6000
            + b" passed; 0 failed; 0 ignored; 0 measured; "
            + b"0 filtered out; finished in 0.01s\n"
        )
        self.assertLess(len(summary), WAN.MAX_LINE_BYTES)
        for same_chunk in (True, False):
            with self.subTest(same_chunk=same_chunk):
                driver = WAN.WanDriver(_options())
                driver.ready_seen = True
                driver.complete_seen = True
                before = _parser_state(driver)
                chunks = (
                    [summary + b"FAILED\n"]
                    if same_chunk
                    else [summary, b"FAILED\n"]
                )
                self._run_stdout(driver, chunks)
                self._assert_error(
                    driver, "finish", "malformed_test_summary"
                )
                self.assertEqual(
                    driver._stdout_probe_category,
                    WAN.RUST_HARNESS_CATEGORY,
                )
                self.assertIsNone(driver.test_summary)
                self.assertEqual(_parser_state(driver), before)


PUBLIC_JS_ERRORS = {
    "encoder-queue-limit": "encoder_queue_limit",
    "encoder-quota": "encoder_quota",
    "first-key-timeout": "first_key_timeout",
    "marker-mismatch": "marker_mismatch",
    "encoder-error": "encoder_error",
    "decoder-error": "decoder_error",
    "missing-frames": "missing_frames",
    "encoder-flush-failed": "encoder_flush_failed",
    "marker-read-failed": "marker_read_failed",
    "encoder-not-annexb": "encoder_not_annexb",
    "keyframe-missing": "keyframe_missing",
    "decoder-overload": "decoder_overload",
    "codec-unsupported": "codec_unsupported",
    "duplicate-receipt": "duplicate_receipt",
    "offer-failed": "offer_failed",
}
JS_ONLY_ERRORS = {
    "decoder-submit-failed": "decoder_submit_failed",
    "decoder-flush-failed": "decoder_flush_failed",
    "decoded-queue-overflow": "decoded_queue_overflow",
    "encoder-flush-failed": "encoder_flush_failed",
    "presentation-failed": "presentation_failed",
    "codec-probe-failed": "codec_probe_failed",
    "webcodecs-unavailable": "webcodecs_unavailable",
    "codec-configure-failed": "codec_configure_failed",
    "canvas-context-unavailable": "canvas_context_unavailable",
}
UNKNOWN_JS_ERRORS = (
    "",
    "unknown",
    "unknown-error",
    "not-a-known-code",
    "reported_error",
    "reported-error",
    "missing_frames",
    "decoded_queue_overflow",
    "decoder-submit-failure",
    "decoder-submit-failed-extra",
    "decoder-submit-failed ",
    " decoder-submit-failed",
    "Decoder-Submit-Failed",
    "DECODER-SUBMIT-FAILED",
    "canvas-context-unavailable2",
    "x" * 300,
)


class WanDriverJsErrorMappingTests(unittest.TestCase):
    def test_known_js_only_tokens_normalize_to_snake_case(self):
        for token, expected in JS_ONLY_ERRORS.items():
            with self.subTest(token=token):
                self.assertEqual(WAN._map_js_error(token), expected)

    def test_existing_public_codes_keep_exact_names(self):
        for token, expected in PUBLIC_JS_ERRORS.items():
            with self.subTest(token=token):
                self.assertEqual(WAN._map_js_error(token), expected)

    def test_unknown_tokens_fall_back_to_reported_error(self):
        for token in UNKNOWN_JS_ERRORS:
            with self.subTest(token=token):
                self.assertEqual(WAN._map_js_error(token), "reported_error")


_UNSET = object()


class WanDriverPreflightTests(unittest.TestCase):
    def setUp(self):
        base = tempfile.mkdtemp(prefix="wan-driver-preflight-")
        self.addCleanup(shutil.rmtree, base, ignore_errors=True)
        self.root = os.path.realpath(base)
        os.chmod(self.root, 0o700)
        self.loose = os.path.join(self.root, "loose")
        os.mkdir(self.loose, 0o755)
        os.chmod(self.loose, 0o755)
        self.other = os.path.join(self.root, "other")
        os.mkdir(self.other, 0o700)
        os.chmod(self.other, 0o700)
        self.link = os.path.join(self.root, "link")
        os.symlink(self.root, self.link)
        self.file = os.path.join(self.root, "home-file")
        with open(self.file, "wb") as handle:
            handle.write(b"not a directory\n")
        self.binary = os.path.join(
            self.root, "rete_server-0123456789abcdef"
        )
        payload = b"fake wan driver test binary\n"
        with open(self.binary, "wb") as handle:
            handle.write(payload)
        os.chmod(self.binary, 0o700)
        self.digest = hashlib.sha256(payload).hexdigest()
        self.output = os.path.join(self.root, "output.json")

    def _run_preflight(self, *, home=_UNSET, tmpdir=_UNSET):
        env = {
            key: value
            for key, value in os.environ.items()
            if key not in ("HOME", "TMPDIR")
        }
        if home is not _UNSET:
            env["HOME"] = home
        if tmpdir is not _UNSET:
            env["TMPDIR"] = tmpdir
        options = WAN.Options(
            binary=self.binary,
            binary_sha256=self.digest,
            output=self.output,
            scene="static",
            route="direct",
            profile=0,
            seed=1,
        )
        driver = WAN.WanDriver(options)
        with mock.patch.dict(os.environ, env, clear=True):
            with mock.patch.object(
                WAN,
                "async_playwright",
                side_effect=AssertionError("Playwright started"),
            ) as playwright:
                error = None
                try:
                    driver._preflight()
                except WAN.DriverError as exc:
                    error = exc
                playwright.assert_not_called()
        return driver, error

    def _assert_preflight_error(self, error, code):
        self.assertIsNotNone(error, f"preflight did not fail with {code}")
        self.assertEqual(error.stage, "child")
        self.assertEqual(error.code, code)

    def test_preflight_accepts_valid_private_env(self):
        driver, error = self._run_preflight(
            home=self.root, tmpdir=self.root
        )
        self.assertIsNone(error)
        self.assertEqual(driver.binary_path, self.binary)
        self.assertEqual(driver.output_path, self.output)
        self.assertIsNotNone(driver.binary_snapshot)
        self.assertTrue(driver.js_source)

    def test_preflight_rejects_invalid_home(self):
        cases = {
            "missing": (_UNSET, self.root),
            "empty": ("", self.root),
            "relative": ("relative/home", self.root),
            "loose_mode": (self.loose, self.root),
            "symlink": (self.link, self.root),
            "not_directory": (self.file, self.root),
        }
        for name, (home, tmpdir) in cases.items():
            with self.subTest(case=name):
                _, error = self._run_preflight(home=home, tmpdir=tmpdir)
                self._assert_preflight_error(error, "private_env_invalid")

    def test_preflight_rejects_invalid_tmpdir(self):
        cases = {
            "missing": (self.root, _UNSET),
            "empty": (self.root, ""),
            "relative": (self.root, "relative/tmp"),
            "loose_mode": (self.root, self.loose),
            "symlink": (self.root, self.link),
            "not_directory": (self.root, self.file),
        }
        for name, (home, tmpdir) in cases.items():
            with self.subTest(case=name):
                _, error = self._run_preflight(home=home, tmpdir=tmpdir)
                self._assert_preflight_error(error, "private_env_invalid")

    def test_preflight_rejects_mismatched_private_env(self):
        cases = {
            "home_elsewhere": (self.other, self.root),
            "tmpdir_elsewhere": (self.root, self.other),
            "both_elsewhere": (self.other, self.other),
        }
        for name, (home, tmpdir) in cases.items():
            with self.subTest(case=name):
                _, error = self._run_preflight(home=home, tmpdir=tmpdir)
                self._assert_preflight_error(error, "private_env_mismatch")


if __name__ == "__main__":
    unittest.main()
