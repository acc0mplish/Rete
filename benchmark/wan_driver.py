#!/usr/bin/env python3
from __future__ import annotations

import asyncio
import base64
import binascii
import errno
import hashlib
import json
import math
import os
import re
import stat
import struct
import sys
import time
from dataclasses import dataclass
from typing import Any, Final

from playwright.async_api import async_playwright

CASE_TIMEOUT_SECONDS: Final = 75.0
MAX_LINE_BYTES: Final = 64 * 1024
MAX_STDOUT_BYTES: Final = 128 * 1024
MAX_STDERR_BYTES: Final = 128 * 1024
MAX_STDERR_CLASSIFY_BYTES: Final = 8 * 1024
MAX_FRAME_BYTES: Final = 1_048_576
MAX_B64_CHARS: Final = 4 * ((MAX_FRAME_BYTES + 2) // 3)
MAX_JS_BYTES: Final = 16 * 1024 * 1024
MAX_BINARY_BYTES: Final = 256 * 1024 * 1024
BINARY_HASH_TIMEOUT_SECONDS: Final = 20.0
MAX_LEGS: Final = 3
MAX_RESOURCE_SAMPLES: Final = 512
SAMPLE_INTERVAL_SECONDS: Final = 0.25
PS_TIMEOUT_SECONDS: Final = 0.5
FRAME_COUNT: Final = 120
WARMUP_FRAMES: Final = 20
MEASURED_FRAMES: Final = 100
SEED_MAX: Final = 2_147_483_647
U64_MAX: Final = (1 << 64) - 1
SAFE_PATH: Final = (
    "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"
)
RUST_TEST_ARGS: Final = (
    "broker::tests::local_wan_probe::local_wan_probe",
    "--exact",
    "--ignored",
    "--nocapture",
    "--test-threads=1",
)
TEST_NAME: Final = RUST_TEST_ARGS[0]
RUNNING_TEST_LINE: Final = "running 1 test"
READY_LINE: Final = f"test {TEST_NAME} ... WAN_READY"
OK_LINE: Final = f"test {TEST_NAME} ... ok"
RUST_FAILURE_LINES: Final = frozenset(
    {
        f"test {TEST_NAME} ... FAILED",
        "failures:",
        "FAILED",
        f"---- {TEST_NAME} stdout ----",
        f"    {TEST_NAME}",
    }
)
RUST_HARNESS_CATEGORY: Final = "rust_harness_failed"
VIRTUAL_URL: Final = "http://127.0.0.1:31999/"
VIRTUAL_HTML: Final = (
    '<!doctype html><html><head><meta charset="utf-8">'
    "<title>rete</title></head><body></body></html>"
)
CHROME_ARGS: Final = [
    "--disable-background-networking",
    "--disable-component-update",
    "--disable-sync",
    "--disable-domain-reliability",
    "--disable-client-side-phishing-detection",
    "--disable-breakpad",
    "--disable-crash-reporter",
    "--no-pings",
    "--no-first-run",
    "--no-default-browser-check",
]

ENCODER_METADATA: Final = {
    "codec": "H.264",
    "format": "annexb",
    "width": 960,
    "height": 540,
    "target_bps": 1_800_000,
    "latency_mode": "quality",
    "target_fps": 20,
}
SCENES: Final = frozenset({"static", "edit", "scroll", "motion", "switch"})
ROUTES: Final = frozenset({"direct", "relay"})
ALLOWED_LEGS: Final = frozenset({"direct", "to_relay", "from_relay"})
REQUIRED_KEYFRAMES: Final = frozenset({0, 40, 80})
JS_ERROR_CODES: Final = {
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
    "decoder-submit-failed": "decoder_submit_failed",
    "decoder-flush-failed": "decoder_flush_failed",
    "decoded-queue-overflow": "decoded_queue_overflow",
    "presentation-failed": "presentation_failed",
    "codec-probe-failed": "codec_probe_failed",
    "webcodecs-unavailable": "webcodecs_unavailable",
    "codec-configure-failed": "codec_configure_failed",
    "canvas-context-unavailable": "canvas_context_unavailable",
    "encoded-timestamp-invalid": "encoded_timestamp_invalid",
    "encoded-index-invalid": "encoded_index_invalid",
    "duplicate-encode-output": "duplicate_encode_output",
    "encoded-before-submit": "encoded_before_submit",
    "encoded-chunk-invalid": "encoded_chunk_invalid",
    "empty-encoded-chunk": "empty_encoded_chunk",
    "encoded-chunk-too-large": "encoded_chunk_too_large",
    "encode-output-failed": "encode_output_failed",
    "offer-payload-missing": "offer_payload_missing",
    "decoded-timestamp-invalid": "decoded_timestamp_invalid",
    "decoded-index-invalid": "decoded_index_invalid",
    "decoded-index-mismatch": "decoded_index_mismatch",
    "decoded-timestamp-mismatch": "decoded_timestamp_mismatch",
    "decoded-frame-unexpected": "decoded_frame_unexpected",
    "decoded-size-mismatch": "decoded_size_mismatch",
    "decode-output-failed": "decode_output_failed",
    "draw-failed": "draw_failed",
    "encoder-not-configured": "encoder_not_configured",
    "frame-create-failed": "frame_create_failed",
    "encode-failed": "encode_failed",
    "deadline-exceeded": "deadline_exceeded",
    "internal-error": "internal_error",
    "insecure-context": "insecure_context",
    "offer-binding-missing": "offer_binding_missing",
    "raf-unavailable": "raf_unavailable",
    "document-body-missing": "document_body_missing",
    "canvas-setup-failed": "canvas_setup_failed",
    "setup-failed": "setup_failed",
    "invalid-receipt-index": "invalid_receipt_index",
    "invalid-scene": "invalid_scene",
    "invalid-seed": "invalid_seed",
    "stopped": "stopped",
}
MISSING_CLOSE_NEEDLE: Final = (
    b"controller session did not report Closed after host close"
)
PROBE_STDERR_FAILURE_SUBSTRINGS: Final = {
    "pre_roll_timeout": (
        b"pre-roll deadline exceeded",
        b"pre-roll flush deadline exceeded",
    ),
    "data_timeout": (b"data progress deadline exceeded",),
    "probe_timeout": (b"probe run deadline exceeded",),
    "route_change": (
        b"route policy changed midrun",
        b"unexpected route round",
        b"loopback endpoint count changed",
        b"cross-route",
        b"shaper direct leg carried traffic in relay-only run",
    ),
    "reordered": (
        b"missing, duplicate or reordered seq",
        b"sent record mismatch",
        b"frame index ",
        b"out of order",
        b"arrival timestamps are not increasing",
        b"arrival before send",
    ),
    "cleanup": (
        b"cleanup timed out",
        b"did not stop before the deadline",
        b"did not stop before trial seal",
        b"did not stop after abort",
        b"stdin reader did not finish",
        b"stdin reader was not started",
        b"stdout writer did not finish within the deadline",
    ),
    "host": (
        b"host streams open failed",
        b"host video queue closed",
        b"host session close failed",
        b"host pump task failed",
        b"direct hub task failed",
        b"host router task failed",
        b"local wan probe: direct hub start failed",
        b"host confirmation timed out",
        b"host confirmation failed",
        b"local wan probe: admitted controller key",
        b"local wan probe: controller was not admitted",
        b"local wan probe: expected Incoming from server",
    ),
    "closed": (
        b"session closed before all frames were delivered",
        b"session closed before the orderly host close was requested",
        b"unexpected session close reason",
        b"unexpected retry flag for session close reason",
        MISSING_CLOSE_NEEDLE,
        b"probe state channel closed",
    ),
    "probe_panicked": (b"local wan probe panicked",),
    "shaper": (
        b"unexpected shaper leg",
        b"duplicate shaper leg",
        b"shaper report missing leg",
        b"shaper required leg",
        b"shaper leg ",
    ),
    "incomplete": (
        b"probe incomplete:",
        b"were never delivered",
        b"final path marker was never matched",
        b"frame lines !=",
        b"measured frame count",
    ),
    "pre_roll_failed": (
        b"pre-roll frame budget exhausted before a stable path",
        b"could not enter the prepared data phase",
        b"local delay begin failed",
        b"printing WAN_READY failed",
    ),
    "setup": (
        b"local wan probe: stdout writer start failed",
        b"local wan probe: broker ",
        b"local wan probe: loopback trial install failed",
        b"local wan probe: local delay configure failed",
        b"local wan probe: certificate generation failed",
        b"local wan probe: server config failed",
        b"local wan probe: link config failed",
        b"local wan probe: setup timed out",
        b"local wan probe: runtime start failed",
    ),
    "transport": (
        b"local wan probe: controller connect failed",
        b"malformed video packet header",
        b"malformed video header",
        b"missing video payload",
        b"missing path marker",
        b"was not delivered before marker",
        b"marker mismatch",
        b"missing sent record",
        b"key flag mismatch",
        b"unexpected pre-roll frame",
        b"malformed pre-roll header",
        b"pre-roll payload mismatch",
        b"unexpected data frame",
        b"payload mismatch",
        b"missing retained payload",
        b"unexpected video stream",
        b"printing WAN_FRAME failed",
        b"printing WAN_LEG failed",
        b"printing WAN_COMPLETE failed",
        b"video acknowledgement failed",
        b"acknowledgement attempted without a service",
        b"bounded sent-frame queue overflow",
        b"sent timestamps are not increasing",
        b"loopback trial rejected",
        b"loopback trial registered only",
        b"stdin header read failed",
        b"stdin payload read failed",
        b"stdin EOF read failed",
        b"stdin has trailing data",
        b"stdin frame stream ended early",
        b"stdin thread spawn failed",
        b"frame receiver closed",
        b"frame 0 is not a key frame",
        b"has invalid key flag",
        b"outside 1..=",
        b"broker connection task panicked",
        b"broker connection task failed",
        b"broker stop signal was dropped",
        b"broker accept loop ended before",
        b"broker accept task failed",
        b"broker accept task panicked",
        b"stdout writer failed",
    ),
}
BINARY_NAME_RE: Final = re.compile(r"rete_server-[0-9a-f]{16}")
SHA256_RE: Final = re.compile(r"[0-9a-fA-F]{64}")
UINT_RE: Final = re.compile(r"(?:0|[1-9][0-9]{0,19})")
B64_RE: Final = re.compile(
    r"(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?"
)
LEG_RE: Final = re.compile(r"[A-Za-z0-9_.:>-]{1,64}")
TEST_RESULT_RE: Final = re.compile(
    r"test result: (ok|FAILED)\. ([0-9]{1,20}) passed; "
    r"([0-9]{1,20}) failed; ([0-9]{1,20}) ignored; "
    r"([0-9]{1,20}) measured; ([0-9]{1,20}) filtered out; "
    r"finished in [0-9]+(?:\.[0-9]+)?s"
)


class DriverError(Exception):
    def __init__(self, stage: str, code: str) -> None:
        super().__init__(code)
        self.stage = stage
        self.code = code


@dataclass(frozen=True)
class Options:
    binary: str
    binary_sha256: str
    output: str
    scene: str
    route: str
    profile: int
    seed: int


@dataclass(frozen=True)
class Receipt:
    index: int
    seq: int
    direct: int
    sent_us: int
    arrival_us: int
    bytes: int

    def as_json(self) -> dict[str, int]:
        return {
            "index": self.index,
            "seq": self.seq,
            "direct": self.direct,
            "sent_us": self.sent_us,
            "arrival_us": self.arrival_us,
            "bytes": self.bytes,
        }


@dataclass(frozen=True)
class Leg:
    leg: str
    received: int
    dropped: int
    delivered: int
    bytes: int
    delayed_us: int
    target_us: int
    max_us: int
    overflow: int

    def as_json(self) -> dict[str, int | str]:
        return {
            "leg": self.leg,
            "received": self.received,
            "dropped": self.dropped,
            "delivered": self.delivered,
            "pending": self.received - self.dropped - self.delivered,
            "bytes": self.bytes,
            "delayed_us": self.delayed_us,
            "target_us": self.target_us,
            "max_us": self.max_us,
            "overflow": self.overflow,
        }


@dataclass(frozen=True)
class BinarySnapshot:
    dev: int
    ino: int
    size: int
    mtime_ns: int
    ctime_ns: int
    mode: int
    uid: int

    @classmethod
    def from_stat(cls, st: os.stat_result) -> BinarySnapshot:
        return cls(
            dev=st.st_dev,
            ino=st.st_ino,
            size=st.st_size,
            mtime_ns=st.st_mtime_ns,
            ctime_ns=st.st_ctime_ns,
            mode=st.st_mode,
            uid=st.st_uid,
        )


def _parse_cli(argv: list[str]) -> Options:
    names = (
        "--binary",
        "--binary-sha256",
        "--output",
        "--scene",
        "--route",
        "--profile",
        "--seed",
    )
    known = frozenset(names)
    values: dict[str, str] = {}
    i = 0
    while i < len(argv):
        token = argv[i]
        if token.startswith("--") and "=" in token:
            name, value = token.split("=", 1)
            i += 1
        elif token in known:
            if i + 1 >= len(argv):
                raise DriverError("cli", "missing_value")
            name = token
            value = argv[i + 1]
            i += 2
        else:
            raise DriverError("cli", "unknown_argument")
        if name not in known or name in values:
            raise DriverError("cli", "unexpected_option")
        values[name] = value

    if len(values) != len(names):
        raise DriverError("cli", "missing_option")

    binary = values["--binary"]
    output = values["--output"]
    if not binary or not output:
        raise DriverError("cli", "empty_path")

    scene = values["--scene"]
    route = values["--route"]
    if scene not in SCENES:
        raise DriverError("cli", "invalid_scene")
    if route not in ROUTES:
        raise DriverError("cli", "invalid_route")

    profile_text = values["--profile"]
    if UINT_RE.fullmatch(profile_text) is None:
        raise DriverError("cli", "invalid_profile")
    profile = int(profile_text)
    if profile < 0 or profile > 4:
        raise DriverError("cli", "invalid_profile")

    seed_text = values["--seed"]
    if UINT_RE.fullmatch(seed_text) is None:
        raise DriverError("cli", "invalid_seed")
    seed = int(seed_text)
    if seed < 1 or seed > SEED_MAX:
        raise DriverError("cli", "invalid_seed")

    return Options(
        binary=binary,
        binary_sha256=values["--binary-sha256"],
        output=output,
        scene=scene,
        route=route,
        profile=profile,
        seed=seed,
    )


def _validate_stat(
    st: os.stat_result, stage: str, *, require_exec: bool
) -> None:
    if stat.S_ISLNK(st.st_mode):
        raise DriverError(stage, "symlink")
    if not stat.S_ISREG(st.st_mode):
        raise DriverError(stage, "not_regular")
    if st.st_uid != os.geteuid():
        raise DriverError(stage, "not_owned")
    if st.st_mode & 0o022:
        raise DriverError(stage, "group_or_other_writable")
    if require_exec and not (st.st_mode & stat.S_IXUSR):
        raise DriverError(stage, "not_executable")


def _open_checked(path: str, stage: str, *, require_exec: bool) -> int:
    try:
        st = os.lstat(path)
    except FileNotFoundError:
        raise DriverError(stage, "missing") from None
    except OSError:
        raise DriverError(stage, "stat_failed") from None
    _validate_stat(st, stage, require_exec=require_exec)

    flags = os.O_RDONLY
    if hasattr(os, "O_NOFOLLOW"):
        flags |= os.O_NOFOLLOW
    try:
        fd = os.open(path, flags)
    except OSError as exc:
        if exc.errno == errno.ELOOP:
            raise DriverError(stage, "symlink") from None
        if exc.errno == errno.ENOENT:
            raise DriverError(stage, "missing") from None
        raise DriverError(stage, "open_failed") from None
    try:
        fst = os.fstat(fd)
        _validate_stat(fst, stage, require_exec=require_exec)
        if fst.st_dev != st.st_dev or fst.st_ino != st.st_ino:
            raise DriverError(stage, "changed")
    except BaseException:
        os.close(fd)
        raise
    return fd


def _hash_fd(
    fd: int,
    stage: str,
    *,
    max_bytes: int = MAX_BINARY_BYTES,
    deadline: float | None = None,
) -> tuple[str, int]:
    if deadline is None:
        deadline = time.monotonic() + BINARY_HASH_TIMEOUT_SECONDS
    digest = hashlib.sha256()
    total = 0
    try:
        while True:
            if time.monotonic() >= deadline:
                raise DriverError(stage, "hash_timeout")
            chunk = os.read(fd, 1024 * 1024)
            if not chunk:
                break
            total += len(chunk)
            if total > max_bytes:
                raise DriverError(stage, "too_large")
            digest.update(chunk)
    except DriverError:
        raise
    except OSError:
        raise DriverError(stage, "read_failed") from None
    if time.monotonic() >= deadline:
        raise DriverError(stage, "hash_timeout")
    return digest.hexdigest(), total


def _read_js(path: str) -> str:
    fd = _open_checked(path, "script", require_exec=False)
    try:
        st = os.fstat(fd)
        if st.st_size <= 0:
            raise DriverError("script", "empty")
        if st.st_size > MAX_JS_BYTES:
            raise DriverError("script", "too_large")
        chunks: list[bytes] = []
        total = 0
        try:
            while True:
                chunk = os.read(fd, 1024 * 1024)
                if not chunk:
                    break
                total += len(chunk)
                if total > MAX_JS_BYTES:
                    raise DriverError("script", "too_large")
                chunks.append(chunk)
        except OSError:
            raise DriverError("script", "read_failed") from None
        data = b"".join(chunks)
        if not data:
            raise DriverError("script", "empty")
        try:
            return data.decode("utf-8")
        except UnicodeDecodeError:
            raise DriverError("script", "invalid_utf8") from None
    finally:
        os.close(fd)


def _parse_uint(text: str) -> int | None:
    if UINT_RE.fullmatch(text) is None:
        return None
    value = int(text)
    if value > U64_MAX:
        return None
    return value


def _finite_nonnegative(value: Any) -> bool:
    if type(value) is int:
        return value >= 0
    if type(value) is float:
        return math.isfinite(value) and value >= 0
    return False


def _map_js_error(error: str) -> str:
    return JS_ERROR_CODES.get(error, "reported_error")


def _cadence_span(start: Any, end: Any) -> int | float:
    if not _finite_nonnegative(start) or not _finite_nonnegative(end):
        raise DriverError("finish", "invalid_span")
    span = end - start
    if not math.isfinite(span) or span <= 0:
        raise DriverError("finish", "invalid_span")
    return span


def _emit_error(
    error: DriverError,
    detail: dict[str, int | bool | None] | None = None,
) -> None:
    line = f"WAN_DRIVER_ERROR stage={error.stage} code={error.code}"
    if error.code == "missing_frames" and detail:
        if "missingIndex" in detail:
            value = detail["missingIndex"]
            text = "none" if value is None else str(value)
            line += f" missing_index={text}"
        if "encodeFlushed" in detail:
            flushed = "true" if detail["encodeFlushed"] else "false"
            line += f" encode_flushed={flushed}"
    sys.stderr.write(line + "\n")
    sys.stderr.flush()


class WanDriver:
    def __init__(self, options: Options) -> None:
        self.options = options
        self.error: DriverError | None = None
        self.binary_path = ""
        self.binary_snapshot: BinarySnapshot | None = None
        self.js_source = ""
        self.output_path = ""
        self._private_env_values: dict[str, str] | None = None

        self.playwright: Any = None
        self.browser: Any = None
        self.context: Any = None
        self.page: Any = None
        self._playwright_started = False
        self._page_close_attempted = False
        self._context_close_attempted = False
        self._browser_close_attempted = False
        self._playwright_stop_attempted = False
        self.scene_stopped = False

        self.child: asyncio.subprocess.Process | None = None
        self.returncode: int | None = None
        self.stdin_closed = False
        self._stdin_lock = asyncio.Lock()
        self.stdout_task: asyncio.Task[None] | None = None
        self.stderr_task: asyncio.Task[None] | None = None
        self.child_wait_task: asyncio.Task[None] | None = None
        self.sampler_task: asyncio.Task[None] | None = None
        self._sampler_stop = asyncio.Event()
        self._ps_proc: asyncio.subprocess.Process | None = None
        self.resource_samples: list[tuple[float, int]] = []
        self.stderr_bytes = 0
        self._stderr_sample = bytearray()
        self._stderr_probe_category: str | None = None
        self._stdout_probe_category: str | None = None

        self.ready_seen = False
        self.complete_seen = False
        self.ready_event = asyncio.Event()
        self.stdout_done_event = asyncio.Event()
        self.stderr_done_event = asyncio.Event()
        self.child_exited_event = asyncio.Event()
        self.expected_lengths: list[int] = []
        self.expected_keys: list[bool] = []
        self.receipts: list[Receipt] = []
        self.legs: list[Leg] = []
        self.test_summary: tuple[int, int, int, int, int] | None = None
        self.rows: list[dict[str, Any]] = []
        self.cadence: dict[str, int | float] | None = None
        self.error_detail: dict[str, int | bool | None] | None = None
        self._last_counts = {"submitted": 0, "encoded": 0, "presented": 0}

    def _set_error(self, stage: str, code: str) -> None:
        if self.error is None:
            self.error = DriverError(stage, code)

    def _raise_if_error(self) -> None:
        if self.error is not None:
            raise self.error

    def _preflight(self) -> None:
        if sys.version_info < (3, 11):
            raise DriverError("runtime", "python_too_old")
        options = self.options
        if SHA256_RE.fullmatch(options.binary_sha256) is None:
            raise DriverError("binary", "invalid_sha256")
        base = os.path.basename(options.binary)
        if BINARY_NAME_RE.fullmatch(base) is None:
            raise DriverError("binary", "invalid_filename")
        binary_path = os.path.abspath(options.binary)
        fd = _open_checked(binary_path, "binary", require_exec=True)
        try:
            st = os.fstat(fd)
            if st.st_size > MAX_BINARY_BYTES:
                raise DriverError("binary", "too_large")
            deadline = time.monotonic() + BINARY_HASH_TIMEOUT_SECONDS
            digest, total = _hash_fd(
                fd,
                "binary",
                max_bytes=MAX_BINARY_BYTES,
                deadline=deadline,
            )
        finally:
            os.close(fd)
        if total <= 0:
            raise DriverError("binary", "empty")
        if digest != options.binary_sha256.lower():
            raise DriverError("binary", "sha256_mismatch")
        self.binary_path = binary_path
        self.binary_snapshot = BinarySnapshot.from_stat(st)

        script_dir = os.path.dirname(os.path.abspath(__file__))
        self.js_source = _read_js(os.path.join(script_dir, "wan-scene.js"))

        output_arg = options.output
        if output_arg.endswith(os.sep):
            raise DriverError("output", "invalid_path")
        output_path = os.path.abspath(output_arg)
        if os.path.lexists(output_path):
            raise DriverError("output", "already_exists")
        parent = os.path.dirname(output_path) or os.curdir
        if not os.path.isdir(parent):
            raise DriverError("output", "parent_missing")
        self.output_path = output_path
        self._private_env_values = self._private_env()

    def _recheck_binary(self) -> None:
        try:
            st = os.lstat(self.binary_path)
        except OSError:
            raise DriverError("binary", "changed") from None
        _validate_stat(st, "binary", require_exec=True)
        if (
            self.binary_snapshot is None
            or BinarySnapshot.from_stat(st) != self.binary_snapshot
        ):
            raise DriverError("binary", "changed")

    async def _on_route(self, route: Any, request: Any) -> None:
        try:
            if request.url == VIRTUAL_URL:
                await route.fulfill(
                    status=200,
                    headers={
                        "content-type": "text/html; charset=utf-8",
                        "cache-control": "no-store",
                    },
                    body=VIRTUAL_HTML,
                )
            else:
                await route.abort()
        except Exception:
            pass

    async def _setup_browser(self) -> None:
        try:
            private_env = self._private_env_values
            if private_env is None:
                private_env = self._private_env()
            browser_env = {
                "PATH": SAFE_PATH,
                "LANG": "en_US.UTF-8",
                "LC_ALL": "en_US.UTF-8",
                "TZ": "UTC",
                **private_env,
            }
            self.playwright = await async_playwright().start()
            self._playwright_started = True
            self.browser = await self.playwright.chromium.launch(
                channel="chrome",
                headless=True,
                args=CHROME_ARGS,
                env=browser_env,
            )
            self.context = await self.browser.new_context(
                service_workers="block",
                accept_downloads=False,
                bypass_csp=False,
            )
            await self.context.route("**/*", self._on_route)
            self.page = await self.context.new_page()
            await self.page.expose_function(
                "offerReteChunk", self._on_offer_chunk
            )
            response = await self.page.goto(
                VIRTUAL_URL, wait_until="domcontentloaded"
            )
            if response is None or response.status != 200:
                raise DriverError("browser", "virtual_page_failed")
            await self.page.add_script_tag(content=self.js_source)
        except DriverError:
            raise
        except Exception:
            raise DriverError("browser", "setup_failed") from None

    @staticmethod
    def _validate_private_dir(value: str) -> None:
        if (
            not value
            or "\x00" in value
            or not os.path.isabs(value)
            or os.path.normpath(value) != value
        ):
            raise DriverError("child", "private_env_invalid")
        try:
            st = os.lstat(value)
        except (OSError, ValueError):
            raise DriverError("child", "private_env_invalid") from None
        if (
            stat.S_ISLNK(st.st_mode)
            or not stat.S_ISDIR(st.st_mode)
            or st.st_uid != os.geteuid()
            or stat.S_IMODE(st.st_mode) != 0o700
        ):
            raise DriverError("child", "private_env_invalid")
        flags = os.O_RDONLY
        if hasattr(os, "O_DIRECTORY"):
            flags |= os.O_DIRECTORY
        if hasattr(os, "O_NOFOLLOW"):
            flags |= os.O_NOFOLLOW
        try:
            fd = os.open(value, flags)
        except OSError:
            raise DriverError("child", "private_env_invalid") from None
        try:
            fst = os.fstat(fd)
        except OSError:
            os.close(fd)
            raise DriverError("child", "private_env_invalid") from None
        os.close(fd)
        if (
            not stat.S_ISDIR(fst.st_mode)
            or fst.st_dev != st.st_dev
            or fst.st_ino != st.st_ino
            or fst.st_uid != st.st_uid
            or stat.S_IMODE(fst.st_mode) != 0o700
        ):
            raise DriverError("child", "private_env_invalid")

    def _private_env(self) -> dict[str, str]:
        home = os.environ.get("HOME")
        tmpdir = os.environ.get("TMPDIR")
        if not isinstance(home, str) or not isinstance(tmpdir, str):
            raise DriverError("child", "private_env_invalid")
        self._validate_private_dir(home)
        self._validate_private_dir(tmpdir)
        parent = os.path.dirname(self.output_path)
        if not parent:
            raise DriverError("child", "private_env_invalid")
        root = os.path.realpath(home)
        if (
            root != os.path.realpath(tmpdir)
            or root != os.path.realpath(parent)
        ):
            raise DriverError("child", "private_env_mismatch")
        return {"HOME": home, "TMPDIR": tmpdir}

    async def _spawn_child(self) -> None:
        self._recheck_binary()
        env = {
            "PATH": SAFE_PATH,
            **self._private_env(),
            "RUST_BACKTRACE": "0",
            "RUST_LOG": "off",
            "TZ": "UTC",
            "RETE_LOCAL_WAN_PROFILE": str(self.options.profile),
            "RETE_LOCAL_WAN_SEED": str(self.options.seed),
            "RETE_LOCAL_WAN_ROUTE": self.options.route,
        }
        try:
            child = await asyncio.create_subprocess_exec(
                self.binary_path,
                *RUST_TEST_ARGS,
                stdin=asyncio.subprocess.PIPE,
                stdout=asyncio.subprocess.PIPE,
                stderr=asyncio.subprocess.PIPE,
                env=env,
                limit=MAX_LINE_BYTES,
            )
        except OSError:
            raise DriverError("child", "spawn_failed") from None
        self.child = child
        self.stdout_task = asyncio.create_task(self._read_stdout())
        self.stderr_task = asyncio.create_task(self._drain_stderr())
        self.child_wait_task = asyncio.create_task(self._watch_child())
        if child.pid is not None:
            self.sampler_task = asyncio.create_task(
                self._sample_resources(child.pid)
            )

    async def _watch_child(self) -> None:
        child = self.child
        if child is None:
            return
        try:
            rc = await child.wait()
            self.returncode = rc
            if rc != 0:
                self._set_error("child", "nonzero_exit")
        except asyncio.CancelledError:
            raise
        except Exception:
            self._set_error("child", "wait_failed")
        finally:
            self.child_exited_event.set()

    def _classify_stderr(self) -> None:
        if self._stderr_probe_category is not None:
            return
        sample = bytes(self._stderr_sample)
        fallback: str | None = None
        missing_close = False
        for category, needles in PROBE_STDERR_FAILURE_SUBSTRINGS.items():
            for needle in needles:
                if needle not in sample:
                    continue
                if needle == MISSING_CLOSE_NEEDLE:
                    missing_close = True
                    continue
                if category == "incomplete":
                    fallback = category
                    continue
                self._stderr_probe_category = category
                return
        if fallback is not None:
            self._stderr_probe_category = fallback
        elif missing_close:
            self._stderr_probe_category = "closed"

    async def _drain_stderr(self) -> None:
        child = self.child
        if child is None or child.stderr is None:
            self.stderr_done_event.set()
            return
        try:
            # Drain stderr independently of stdout errors so classification
            # never depends on which reader notices the failure first.
            while True:
                chunk = await child.stderr.read(64 * 1024)
                if not chunk:
                    if self.stderr_bytes > 0:
                        self._set_error("protocol", "stderr_output")
                    break
                self.stderr_bytes += len(chunk)
                remaining = MAX_STDERR_CLASSIFY_BYTES - len(self._stderr_sample)
                if remaining > 0:
                    self._stderr_sample.extend(chunk[:remaining])
                if self.stderr_bytes > MAX_STDERR_BYTES:
                    self._set_error("protocol", "stderr_too_large")
                    break
        except asyncio.CancelledError:
            raise
        except Exception:
            self._set_error("protocol", "stderr_read_failed")
        finally:
            try:
                self._classify_stderr()
            except Exception:
                pass
            self.stderr_done_event.set()


    @staticmethod
    def _is_rust_failure_raw_line(raw: bytes) -> bool:
        if len(raw) > MAX_LINE_BYTES or not raw.endswith(b"\n"):
            return False
        body = raw[:-1]
        if body.endswith(b"\r"):
            body = body[:-1]
        try:
            line = body.decode("ascii")
        except UnicodeDecodeError:
            return False
        return line in RUST_FAILURE_LINES

    def _scan_rust_failure_line(self, raw: bytes) -> None:
        if self._stdout_probe_category is not None:
            return
        if self._is_rust_failure_raw_line(raw):
            self._stdout_probe_category = RUST_HARNESS_CATEGORY

    async def _read_stdout(self) -> None:
        child = self.child
        if child is None or child.stdout is None:
            self.stdout_done_event.set()
            return
        reader = child.stdout
        total = 0
        pending = bytearray()
        discarding = False
        try:
            while True:
                if self.error is not None and total >= MAX_STDOUT_BYTES:
                    break
                chunk = await reader.read(64 * 1024)
                if not chunk:
                    break
                cap_reached = False
                if self.error is not None:
                    remaining = MAX_STDOUT_BYTES - total
                    if remaining <= 0:
                        break
                    if len(chunk) > remaining:
                        chunk = chunk[:remaining]
                        cap_reached = True
                    total += len(chunk)
                else:
                    total += len(chunk)
                    if total > MAX_STDOUT_BYTES:
                        self._set_error("protocol", "stdout_too_large")
                        break
                if discarding:
                    newline = chunk.find(b"\n")
                    if newline < 0:
                        if cap_reached:
                            break
                        continue
                    chunk = chunk[newline + 1 :]
                    discarding = False
                pending.extend(chunk)
                start = 0
                while True:
                    newline = pending.find(b"\n", start)
                    if newline < 0:
                        break
                    raw = bytes(pending[start : newline + 1])
                    start = newline + 1
                    if self.error is None:
                        if len(raw) > MAX_LINE_BYTES:
                            self._set_error("protocol", "line_too_long")
                            continue
                        try:
                            line = raw[:-1].decode("ascii")
                        except UnicodeDecodeError:
                            self._set_error(
                                "protocol", "non_ascii_output"
                            )
                            continue
                        if line.endswith("\r"):
                            line = line[:-1]
                        try:
                            await self._handle_line(line)
                        except DriverError as exc:
                            self._set_error(exc.stage, exc.code)
                            self._scan_rust_failure_line(raw)
                    else:
                        self._scan_rust_failure_line(raw)
                if start:
                    del pending[:start]
                if self.error is None and len(pending) > MAX_LINE_BYTES:
                    self._set_error("protocol", "line_too_long")
                if (
                    self.error is not None
                    and len(pending) > MAX_LINE_BYTES
                ):
                    pending.clear()
                    discarding = True
                if cap_reached:
                    break
            if self.error is None and pending:
                self._set_error("protocol", "unterminated_line")
        except DriverError as exc:
            self._set_error(exc.stage, exc.code)
        except asyncio.CancelledError:
            raise
        except Exception:
            self._set_error("protocol", "stdout_read_failed")
        finally:
            self.stdout_done_event.set()

    @staticmethod
    def _is_ready_line(line: str) -> bool:
        return line == "WAN_READY" or line == READY_LINE

    async def _handle_line(self, line: str) -> None:
        if line.strip() == "":
            return

        if not self.ready_seen:
            if self._is_ready_line(line):
                self.ready_seen = True
                self.ready_event.set()
                return
            if line == RUNNING_TEST_LINE:
                if getattr(self, "_running_test_seen", False):
                    raise DriverError("protocol", "line_before_ready")
                self._running_test_seen = True
                return
            if line in RUST_FAILURE_LINES:
                self._stdout_probe_category = RUST_HARNESS_CATEGORY
            raise DriverError("protocol", "line_before_ready")

        if self._is_ready_line(line):
            raise DriverError("protocol", "duplicate_ready")

        if self.test_summary is not None:
            raise DriverError("protocol", "line_after_summary")

        if line.startswith("WAN_FRAME"):
            if self.complete_seen:
                raise DriverError("protocol", "frame_after_complete")
            await self._handle_receipt(line)
            return
        if line.startswith("WAN_LEG"):
            if self.complete_seen:
                raise DriverError("protocol", "leg_after_complete")
            self._handle_leg(line)
            return
        if line == "WAN_COMPLETE":
            self._handle_complete()
            return
        if line.startswith("WAN_"):
            raise DriverError("protocol", "unknown_wan_line")
        if line.startswith("test result:"):
            self._handle_summary(line)
            return
        if self.complete_seen and (line == "ok" or line == OK_LINE):
            if getattr(self, "_test_ok_seen", False):
                raise DriverError("protocol", "unexpected_output")
            self._test_ok_seen = True
            return
        if line in RUST_FAILURE_LINES:
            self._stdout_probe_category = RUST_HARNESS_CATEGORY
        raise DriverError("protocol", "unexpected_output")

    async def _handle_receipt(self, line: str) -> None:
        parts = line.split(",")
        if len(parts) != 7 or parts[0] != "WAN_FRAME":
            raise DriverError("protocol", "malformed_frame")
        index = _parse_uint(parts[1])
        seq = _parse_uint(parts[2])
        direct_text = parts[3]
        sent_us = _parse_uint(parts[4])
        arrival_us = _parse_uint(parts[5])
        nbytes = _parse_uint(parts[6])
        if (
            index is None
            or seq is None
            or direct_text not in ("0", "1")
            or sent_us is None
            or arrival_us is None
            or nbytes is None
        ):
            raise DriverError("protocol", "malformed_frame")
        direct = 1 if direct_text == "1" else 0
        expected_index = len(self.receipts)
        if expected_index >= FRAME_COUNT:
            raise DriverError("transport", "too_many_frames")
        if index != expected_index:
            raise DriverError("transport", "index_order")
        if (
            len(self.expected_lengths) <= index
            or len(self.expected_keys) <= index
        ):
            raise DriverError("transport", "unverified_frame")
        expected_direct = 1 if self.options.route == "direct" else 0
        if direct != expected_direct:
            raise DriverError("transport", "cross_route")
        if nbytes != self.expected_lengths[index]:
            raise DriverError("transport", "length_mismatch")
        if arrival_us < sent_us:
            raise DriverError("transport", "time_order")
        if index == 0:
            if seq <= 16:
                raise DriverError("transport", "sequence_order")
        else:
            prev = self.receipts[-1]
            if seq != prev.seq + 1:
                raise DriverError("transport", "sequence_order")
            if sent_us <= prev.sent_us:
                raise DriverError("transport", "sent_time_order")
            if arrival_us <= prev.arrival_us:
                raise DriverError("transport", "arrival_time_order")

        receipt = Receipt(
            index=index,
            seq=seq,
            direct=direct,
            sent_us=sent_us,
            arrival_us=arrival_us,
            bytes=nbytes,
        )
        self.receipts.append(receipt)
        if self.page is None:
            raise DriverError("scene", "receipt_page_missing")
        try:
            result = await self.page.evaluate(
                "i=>window.receivedReteChunk(i)", index
            )
        except Exception:
            self._raise_if_error()
            code = await self._scene_error_code()
            raise DriverError(
                "scene", code or "receipt_callback_failed"
            ) from None
        if result is not True:
            code = await self._scene_error_code()
            raise DriverError("scene", code or "receipt_callback_failed")

    def _handle_leg(self, line: str) -> None:
        parts = line.split(",")
        if len(parts) != 10 or parts[0] != "WAN_LEG":
            raise DriverError("protocol", "malformed_leg")
        if len(self.receipts) != FRAME_COUNT:
            raise DriverError("protocol", "leg_before_last_receipt")
        leg_name = parts[1]
        if LEG_RE.fullmatch(leg_name) is None:
            raise DriverError("protocol", "malformed_leg")
        if leg_name not in ALLOWED_LEGS:
            raise DriverError("protocol", "unknown_leg")
        if any(existing.leg == leg_name for existing in self.legs):
            raise DriverError("protocol", "duplicate_leg")
        if len(self.legs) >= MAX_LEGS:
            raise DriverError("protocol", "too_many_legs")
        nums: list[int] = []
        for text in parts[2:]:
            value = _parse_uint(text)
            if value is None:
                raise DriverError("protocol", "malformed_leg")
            nums.append(value)
        (
            received,
            dropped,
            delivered,
            incoming_bytes,
            delayed_us,
            target_us,
            max_us,
            overflow,
        ) = nums
        self.legs.append(
            Leg(
                leg=leg_name,
                received=received,
                dropped=dropped,
                delivered=delivered,
                bytes=incoming_bytes,
                delayed_us=delayed_us,
                target_us=target_us,
                max_us=max_us,
                overflow=overflow,
            )
        )

    def _validate_legs(self) -> None:
        if self.options.route == "direct":
            required = frozenset({"direct"})
        else:
            required = frozenset({"to_relay", "from_relay"})
        seen: set[str] = set()
        for leg in self.legs:
            if leg.leg not in ALLOWED_LEGS:
                raise DriverError("protocol", "unknown_leg")
            if leg.leg in seen:
                raise DriverError("protocol", "duplicate_leg")
            seen.add(leg.leg)
            used = (
                leg.received != 0
                or leg.dropped != 0
                or leg.delivered != 0
                or leg.bytes != 0
                or leg.delayed_us != 0
                or leg.target_us != 0
                or leg.max_us != 0
                or leg.overflow != 0
            )
            if self.options.route == "relay" and leg.leg == "direct" and used:
                raise DriverError("protocol", "relay_direct_traffic")
            if leg.overflow != 0:
                raise DriverError("protocol", "leg_overflow")
            if leg.received == 0:
                if leg.leg in required:
                    raise DriverError("protocol", "empty_leg")
                if (
                    leg.dropped != 0
                    or leg.delivered != 0
                    or leg.bytes != 0
                    or leg.delayed_us != 0
                    or leg.target_us != 0
                    or leg.max_us != 0
                ):
                    raise DriverError("protocol", "inconsistent_leg")
                continue
            if leg.dropped + leg.delivered > leg.received:
                raise DriverError("protocol", "inconsistent_leg")
            if leg.bytes < leg.received:
                raise DriverError("protocol", "inconsistent_leg")
            if leg.delivered == 0:
                raise DriverError("protocol", "empty_leg")
            if (
                leg.target_us <= 0
                or leg.delayed_us <= 0
                or leg.max_us <= 0
            ):
                raise DriverError("protocol", "empty_leg")
            if leg.delayed_us < leg.target_us:
                raise DriverError("protocol", "inconsistent_leg")
            if leg.max_us * leg.delivered < leg.delayed_us:
                raise DriverError("protocol", "inconsistent_leg")
            if leg.max_us > leg.delayed_us:
                raise DriverError("protocol", "inconsistent_leg")
        if not required.issubset(seen):
            raise DriverError("protocol", "missing_route_leg")
        if len(self.legs) != MAX_LEGS or seen != ALLOWED_LEGS:
            raise DriverError("protocol", "missing_leg")

    def _handle_complete(self) -> None:
        if self.complete_seen:
            raise DriverError("protocol", "duplicate_complete")
        if len(self.receipts) != FRAME_COUNT:
            raise DriverError("protocol", "complete_before_all_frames")
        if not self.legs:
            raise DriverError("protocol", "complete_without_legs")
        if self.test_summary is not None:
            raise DriverError("protocol", "complete_after_summary")
        self._validate_legs()
        self.complete_seen = True

    def _handle_summary(self, line: str) -> None:
        if not self.complete_seen:
            raise DriverError("finish", "summary_before_complete")
        if self.test_summary is not None:
            raise DriverError("finish", "duplicate_test_summary")
        match = TEST_RESULT_RE.fullmatch(line)
        if match is None:
            raise DriverError("finish", "malformed_test_summary")
        status = match.group(1)
        raw_counts = (
            match.group(2),
            match.group(3),
            match.group(4),
            match.group(5),
            match.group(6),
        )
        counts: list[int] = []
        for text in raw_counts:
            if not 1 <= len(text) <= 20 or any(
                ch < "0" or ch > "9" for ch in text
            ):
                raise DriverError("finish", "malformed_test_summary")
            try:
                counts.append(int(text))
            except ValueError:
                raise DriverError(
                    "finish", "malformed_test_summary"
                ) from None
        passed, failed, ignored, measured, filtered = counts
        if (
            status != "ok"
            or passed != 1
            or failed != 0
            or ignored != 0
            or measured != 0
        ):
            raise DriverError("finish", "test_not_single_pass")
        self.test_summary = (passed, failed, ignored, measured, filtered)

    async def _on_offer_chunk(self, index: Any, key: Any, b64: Any) -> bool:
        try:
            async with self._stdin_lock:
                if self.error is not None:
                    raise DriverError("transport", "case_failed")
                if type(index) is not int:
                    raise DriverError("transport", "bad_index_type")
                if type(key) is not bool:
                    raise DriverError("transport", "bad_key_type")
                if not isinstance(b64, str):
                    raise DriverError("transport", "bad_payload_type")
                expected_index = len(self.expected_lengths)
                if expected_index >= FRAME_COUNT:
                    raise DriverError("transport", "too_many_frames")
                if index != expected_index:
                    raise DriverError("transport", "frame_order")
                if expected_index in REQUIRED_KEYFRAMES and not key:
                    if expected_index == 0:
                        raise DriverError("transport", "first_frame_not_key")
                    raise DriverError("transport", "keyframe_missing")
                if len(b64) == 0 or len(b64) > MAX_B64_CHARS:
                    raise DriverError("transport", "frame_length")
                if B64_RE.fullmatch(b64) is None:
                    raise DriverError("transport", "base64_invalid")
                try:
                    raw = base64.b64decode(b64, validate=True)
                except (binascii.Error, ValueError):
                    raise DriverError("transport", "base64_invalid") from None
                if len(raw) < 1 or len(raw) > MAX_FRAME_BYTES:
                    raise DriverError("transport", "frame_length")
                if base64.b64encode(raw).decode("ascii") != b64:
                    raise DriverError("transport", "base64_noncanonical")
                if not (
                    raw.startswith(b"\x00\x00\x00\x01")
                    or raw.startswith(b"\x00\x00\x01")
                ):
                    raise DriverError("transport", "not_annexb")
                child = self.child
                if (
                    child is None
                    or child.stdin is None
                    or child.returncode is not None
                    or self.stdin_closed
                ):
                    raise DriverError("transport", "stdin_unavailable")
                header = struct.pack(
                    ">IBI", index, 1 if key else 0, len(raw)
                )
                self.expected_lengths.append(len(raw))
                self.expected_keys.append(key)
                try:
                    child.stdin.write(header + raw)
                    await child.stdin.drain()
                    if index == FRAME_COUNT - 1:
                        child.stdin.close()
                        await child.stdin.wait_closed()
                        self.stdin_closed = True
                except Exception:
                    raise DriverError("transport", "stdin_write_failed") from None
                return True
        except DriverError as exc:
            self._set_error(exc.stage, exc.code)
            raise RuntimeError(exc.code) from None
        except asyncio.CancelledError:
            raise
        except Exception:
            self._set_error("transport", "offer_failed")
            raise RuntimeError("offer_failed") from None

    async def _wait_for_ready(self) -> None:
        while not self.ready_seen:
            self._raise_if_error()
            if self.stdout_done_event.is_set():
                self._raise_if_error()
                raise DriverError("ready", "no_ready")
            try:
                await asyncio.wait_for(self.ready_event.wait(), 0.05)
            except TimeoutError:
                pass
        self._raise_if_error()

    async def _scene_error_code(self) -> str | None:
        page = self.page
        if page is None:
            return None
        try:
            result = await asyncio.wait_for(
                page.evaluate("()=>window.readReteScene()"), 1.0
            )
        except Exception:
            return None
        if not isinstance(result, dict):
            return None
        error = result.get("error")
        if not isinstance(error, str) or not error:
            return None
        if error == "missing-frames":
            try:
                self._record_error_detail(result)
            except DriverError:
                return "bad_error_detail"
        return _map_js_error(error)

    def _record_error_detail(self, result: dict[str, Any]) -> None:
        detail: dict[str, int | bool | None] = {}
        if "missingIndex" in result:
            missing = result["missingIndex"]
            if missing is not None and (
                type(missing) is not int
                or missing < 0
                or missing >= FRAME_COUNT
            ):
                raise DriverError("scene", "bad_error_detail")
            detail["missingIndex"] = missing
        if "encodeFlushed" in result:
            flushed = result["encodeFlushed"]
            if type(flushed) is not bool:
                raise DriverError("scene", "bad_error_detail")
            detail["encodeFlushed"] = flushed
        self.error_detail = detail

    async def _start_scene(self) -> None:
        self._raise_if_error()
        if self.page is None:
            raise DriverError("scene", "start_failed")
        try:
            started = await self.page.evaluate(
                "args=>window.startReteScene(args)",
                {"scene": self.options.scene, "seed": self.options.seed},
            )
        except Exception:
            self._raise_if_error()
            code = await self._scene_error_code()
            raise DriverError("scene", code or "start_failed") from None
        self._raise_if_error()
        if started is not True:
            code = await self._scene_error_code()
            raise DriverError("scene", code or "not_started")

    async def _poll_scene(self) -> None:
        while True:
            self._raise_if_error()
            if self.stdout_done_event.is_set():
                if not self.complete_seen:
                    raise DriverError(
                        "finish", "stdout_closed_before_complete"
                    )
                if self.test_summary is None:
                    raise DriverError("finish", "missing_test_summary")
            if self.page is None:
                raise DriverError("scene", "page_missing")
            try:
                result = await self.page.evaluate(
                    "()=>window.readReteScene()"
                )
            except Exception:
                self._raise_if_error()
                raise DriverError("scene", "poll_failed") from None
            self._raise_if_error()
            if self._validate_scene_poll(result):
                return
            await asyncio.sleep(0.02)

    def _validate_scene_poll(self, result: Any) -> bool:
        if not isinstance(result, dict):
            raise DriverError("scene", "bad_result")
        required = (
            "done",
            "error",
            "rows",
            "submitted",
            "encoded",
            "presented",
        )
        if any(name not in result for name in required):
            raise DriverError("scene", "bad_result")
        done = result["done"]
        error = result["error"]
        rows = result["rows"]
        if type(done) is not bool:
            raise DriverError("scene", "bad_result")
        if error is not None and not isinstance(error, str):
            raise DriverError("scene", "bad_result")
        if not isinstance(rows, list) or len(rows) > FRAME_COUNT:
            raise DriverError("scene", "bad_rows")
        if isinstance(error, str) and error:
            if error == "missing-frames":
                self._record_error_detail(result)
            raise DriverError("scene", _map_js_error(error))
        for name in ("submitted", "encoded", "presented"):
            value = result[name]
            if type(value) is not int:
                raise DriverError("scene", "bad_counts")
            if value < 0 or value > FRAME_COUNT:
                raise DriverError("scene", "bad_counts")
            if value < self._last_counts[name]:
                raise DriverError("scene", "counts_regressed")
            self._last_counts[name] = value
        if not done:
            return False
        self._validate_scene_final(result)
        return True

    def _validate_scene_final(self, result: dict[str, Any]) -> None:
        rows = result["rows"]
        if len(rows) != FRAME_COUNT:
            raise DriverError("scene", "row_count")
        for name in ("submitted", "encoded", "presented"):
            if result[name] != FRAME_COUNT:
                raise DriverError("scene", "bad_counts")
        if (
            len(self.expected_lengths) != FRAME_COUNT
            or len(self.expected_keys) != FRAME_COUNT
        ):
            raise DriverError("scene", "incomplete_frames")

        normalized: list[dict[str, Any]] = []
        time_fields = (
            "submitMs",
            "encodedMs",
            "receiptMs",
            "decodedMs",
            "drawMs",
            "presentMs",
        )
        row_keys = (
            "index",
            "key",
            "bytes",
            "inputMs",
            *time_fields,
            "markerOk",
        )
        for i, row in enumerate(rows):
            if not isinstance(row, dict):
                raise DriverError("scene", "bad_row")
            if any(name not in row for name in row_keys):
                raise DriverError("scene", "bad_row")
            index = row["index"]
            key = row["key"]
            nbytes = row["bytes"]
            if type(index) is not int or index != i:
                raise DriverError("scene", "row_index")
            if type(key) is not bool:
                raise DriverError("scene", "row_key")
            if i in REQUIRED_KEYFRAMES and key is not True:
                raise DriverError("scene", "keyframe_missing")
            if key != self.expected_keys[i]:
                raise DriverError("scene", "row_key")
            if type(nbytes) is not int or nbytes != self.expected_lengths[i]:
                raise DriverError("scene", "row_length")
            if row["markerOk"] is not True:
                raise DriverError("scene", "marker_failed")

            input_ms = row["inputMs"]
            if input_ms is None:
                if self.options.scene != "static":
                    raise DriverError("scene", "input_time_missing")
                previous: int | float | None = None
            else:
                if not _finite_nonnegative(input_ms):
                    raise DriverError("scene", "bad_timestamp")
                previous = input_ms

            times: list[int | float] = []
            for name in time_fields:
                value = row[name]
                if not _finite_nonnegative(value):
                    raise DriverError("scene", "bad_timestamp")
                if previous is not None and value < previous:
                    raise DriverError("scene", "timestamp_order")
                previous = value
                times.append(value)

            normalized.append(
                {
                    "index": index,
                    "key": key,
                    "bytes": nbytes,
                    "inputMs": input_ms,
                    "submitMs": times[0],
                    "encodedMs": times[1],
                    "receiptMs": times[2],
                    "decodedMs": times[3],
                    "drawMs": times[4],
                    "presentMs": times[5],
                    "markerOk": True,
                }
            )
        self.rows = normalized


    async def _sample_once(self, pid: int) -> None:
        proc: asyncio.subprocess.Process | None = None
        out = b""
        try:
            proc = await asyncio.create_subprocess_exec(
                "/bin/ps",
                "-p",
                str(pid),
                "-o",
                "%cpu=,rss=",
                stdin=asyncio.subprocess.DEVNULL,
                stdout=asyncio.subprocess.PIPE,
                stderr=asyncio.subprocess.DEVNULL,
                env={"PATH": SAFE_PATH, "LC_ALL": "C", "TZ": "UTC"},
                limit=4096,
            )
            self._ps_proc = proc
            try:
                out, _ = await asyncio.wait_for(
                    proc.communicate(), PS_TIMEOUT_SECONDS
                )
            except TimeoutError:
                if proc.returncode is None:
                    try:
                        proc.kill()
                    except (ProcessLookupError, OSError):
                        pass
                try:
                    await asyncio.wait_for(proc.wait(), PS_TIMEOUT_SECONDS)
                except Exception:
                    pass
                return
        except asyncio.CancelledError:
            if proc is not None and proc.returncode is None:
                try:
                    proc.kill()
                except (ProcessLookupError, OSError):
                    pass
                try:
                    await asyncio.wait_for(proc.wait(), PS_TIMEOUT_SECONDS)
                except Exception:
                    pass
            raise
        except Exception:
            return
        finally:
            if self._ps_proc is proc:
                self._ps_proc = None
        try:
            text = out.decode("ascii", "strict").strip()
            parts = text.split()
            if len(parts) != 2:
                return
            cpu = float(parts[0])
            if not math.isfinite(cpu) or cpu < 0:
                return
            if not parts[1].isdigit():
                return
            rss = int(parts[1])
            if rss < 0:
                return
            if len(self.resource_samples) < MAX_RESOURCE_SAMPLES:
                self.resource_samples.append((cpu, rss))
        except Exception:
            return

    async def _sample_resources(self, pid: int) -> None:
        try:
            while (
                not self._sampler_stop.is_set()
                and len(self.resource_samples) < MAX_RESOURCE_SAMPLES
            ):
                child = self.child
                if child is None or child.returncode is not None:
                    break
                await self._sample_once(pid)
                if self._sampler_stop.is_set():
                    break
                try:
                    await asyncio.wait_for(
                        self._sampler_stop.wait(), SAMPLE_INTERVAL_SECONDS
                    )
                except TimeoutError:
                    pass
        except asyncio.CancelledError:
            raise
        except Exception:
            pass

    async def _stop_sampler(self) -> None:
        self._sampler_stop.set()
        task = self.sampler_task
        self.sampler_task = None
        if task is not None:
            try:
                await asyncio.wait_for(task, 1.5)
            except (Exception, asyncio.CancelledError):
                pass
            if not task.done():
                task.cancel()
                try:
                    await asyncio.wait_for(task, 1.0)
                except (Exception, asyncio.CancelledError):
                    pass
            if task.done():
                try:
                    await task
                except (Exception, asyncio.CancelledError):
                    pass
        proc = self._ps_proc
        if proc is not None and proc.returncode is None:
            try:
                proc.kill()
            except (ProcessLookupError, OSError):
                pass
            try:
                await asyncio.wait_for(proc.wait(), 0.5)
            except (Exception, asyncio.CancelledError):
                pass

    async def _wait_for_child_finish(self) -> None:
        while not self.stdout_done_event.is_set():
            self._raise_if_error()
            try:
                await asyncio.wait_for(self.stdout_done_event.wait(), 0.05)
            except TimeoutError:
                pass
        self._raise_if_error()
        try:
            await asyncio.wait_for(self.child_exited_event.wait(), 2.0)
        except TimeoutError:
            self._raise_if_error()
            raise DriverError("finish", "child_did_not_exit") from None
        self._raise_if_error()
        if not self.stderr_done_event.is_set():
            try:
                await asyncio.wait_for(self.stderr_done_event.wait(), 2.0)
            except TimeoutError:
                self._raise_if_error()
                raise DriverError("finish", "stderr_not_drained") from None
        self._raise_if_error()
        if self.stderr_bytes > 0:
            raise DriverError("protocol", "stderr_output")
        if self.returncode != 0:
            raise DriverError("child", "nonzero_exit")

    def _validate_final(self) -> None:
        self._raise_if_error()
        if not self.ready_seen:
            raise DriverError("protocol", "ready_missing")
        if not self.complete_seen:
            raise DriverError("finish", "missing_complete")
        if len(self.receipts) != FRAME_COUNT:
            raise DriverError("finish", "receipt_count")
        if (
            len(self.expected_lengths) != FRAME_COUNT
            or len(self.expected_keys) != FRAME_COUNT
        ):
            raise DriverError("finish", "frame_count")
        if len(self.legs) != MAX_LEGS or not ALLOWED_LEGS.issubset(
            {leg.leg for leg in self.legs}
        ):
            raise DriverError("finish", "missing_legs")
        if self.test_summary is None:
            raise DriverError("finish", "missing_test_summary")
        if len(self.rows) != FRAME_COUNT:
            raise DriverError("finish", "missing_rows")
        if any(
            self.rows[i].get("key") is not True
            or self.expected_keys[i] is not True
            for i in REQUIRED_KEYFRAMES
        ):
            raise DriverError("finish", "keyframe_missing")
        if (
            len(self.receipts[WARMUP_FRAMES:]) != MEASURED_FRAMES
            or len(self.rows[WARMUP_FRAMES:]) != MEASURED_FRAMES
        ):
            raise DriverError("finish", "measured_count")
        if self.returncode != 0:
            raise DriverError("child", "nonzero_exit")
        self.cadence = self._compute_cadence()

    def _compute_cadence(self) -> dict[str, int | float]:
        if len(self.rows) != FRAME_COUNT or len(self.receipts) != FRAME_COUNT:
            raise DriverError("finish", "invalid_span")
        first = self.rows[0]
        submit0 = first.get("submitMs")
        encoded0 = first.get("encodedMs")
        if not _finite_nonnegative(submit0) or not _finite_nonnegative(encoded0):
            raise DriverError("finish", "invalid_span")
        latency = encoded0 - submit0
        if not math.isfinite(latency) or latency < 0:
            raise DriverError("finish", "invalid_span")
        submit_span = _cadence_span(
            self.rows[WARMUP_FRAMES].get("submitMs"),
            self.rows[FRAME_COUNT - 1].get("submitMs"),
        )
        present_span = _cadence_span(
            self.rows[WARMUP_FRAMES].get("presentMs"),
            self.rows[FRAME_COUNT - 1].get("presentMs"),
        )
        transport_span = _cadence_span(
            self.receipts[WARMUP_FRAMES].sent_us,
            self.receipts[FRAME_COUNT - 1].sent_us,
        )
        submit_fps = (MEASURED_FRAMES - 1) * 1000 / submit_span
        present_fps = (MEASURED_FRAMES - 1) * 1000 / present_span
        transport_fps = (
            (MEASURED_FRAMES - 1) * 1_000_000 / transport_span
        )
        if not (
            math.isfinite(submit_fps)
            and math.isfinite(present_fps)
            and math.isfinite(transport_fps)
        ):
            raise DriverError("finish", "invalid_span")
        return {
            "first_frame_latency_ms": latency,
            "submit_fps": submit_fps,
            "present_fps": present_fps,
            "transport_fps": transport_fps,
        }

    async def _close_stdin_quiet(self) -> None:
        child = self.child
        if child is None or child.stdin is None or self.stdin_closed:
            return
        self.stdin_closed = True
        try:
            child.stdin.close()
        except (Exception, asyncio.CancelledError):
            pass
        try:
            await asyncio.wait_for(child.stdin.wait_closed(), 0.5)
        except (Exception, asyncio.CancelledError):
            pass

    async def _stop_scene(self) -> None:
        if self.scene_stopped or self.page is None:
            return
        self.scene_stopped = True
        try:
            await asyncio.wait_for(
                self.page.evaluate("()=>window.stopReteScene()"), 1.5
            )
        except (Exception, asyncio.CancelledError):
            raise DriverError("cleanup", "stop_scene_failed") from None

    async def _settle_child(self, *, required: bool) -> DriverError | None:
        child = self.child
        if child is None:
            return None
        try:
            await self._close_stdin_quiet()
        except (Exception, asyncio.CancelledError):
            pass
        error: DriverError | None = None
        if child.returncode is None:
            try:
                await asyncio.wait_for(child.wait(), 0.4)
            except (Exception, asyncio.CancelledError):
                pass
            if child.returncode is None:
                if required:
                    error = DriverError("cleanup", "child_not_exited")
                try:
                    child.terminate()
                except (ProcessLookupError, OSError):
                    pass
                try:
                    await asyncio.wait_for(child.wait(), 1.0)
                except (Exception, asyncio.CancelledError):
                    pass
                if child.returncode is None:
                    try:
                        child.kill()
                    except (ProcessLookupError, OSError):
                        pass
                    try:
                        await asyncio.wait_for(child.wait(), 1.0)
                    except (Exception, asyncio.CancelledError):
                        pass
                    if child.returncode is None and error is None:
                        error = DriverError("cleanup", "child_unsettled")
        self.returncode = child.returncode
        return error

    async def _force_reap_child(self) -> None:
        child = self.child
        if child is None:
            return
        if child.returncode is None:
            try:
                child.terminate()
            except (ProcessLookupError, OSError):
                pass
            try:
                await asyncio.wait_for(child.wait(), 1.0)
            except (Exception, asyncio.CancelledError):
                pass
        if child.returncode is None:
            try:
                child.kill()
            except (ProcessLookupError, OSError):
                pass
            try:
                await asyncio.wait_for(child.wait(), 1.0)
            except (Exception, asyncio.CancelledError):
                pass
        self.returncode = child.returncode

    async def _await_task(
        self, task: asyncio.Task[None] | None, timeout: float
    ) -> None:
        if task is None:
            return
        if not task.done():
            try:
                await asyncio.wait_for(asyncio.shield(task), timeout)
            except (Exception, asyncio.CancelledError):
                pass
        if not task.done():
            task.cancel()
            try:
                await asyncio.wait_for(task, 0.5)
            except (Exception, asyncio.CancelledError):
                pass
        if task.done():
            try:
                await task
            except (Exception, asyncio.CancelledError):
                pass

    async def _settle_io_tasks(self) -> None:
        for task in (
            self.stdout_task,
            self.stderr_task,
            self.child_wait_task,
        ):
            try:
                await self._await_task(task, 1.0)
            except (Exception, asyncio.CancelledError):
                pass

    async def _close_browser(self) -> DriverError | None:
        error: DriverError | None = None
        browser_timeout = False
        playwright_timeout = False
        if self.page is not None and not self._page_close_attempted:
            self._page_close_attempted = True
            try:
                closed = False
                try:
                    closed = self.page.is_closed()
                except (Exception, asyncio.CancelledError):
                    closed = False
                if not closed:
                    await asyncio.wait_for(self.page.close(), 2.0)
            except (Exception, asyncio.CancelledError):
                if error is None:
                    error = DriverError("cleanup", "page_close_failed")
        if self.context is not None and not self._context_close_attempted:
            self._context_close_attempted = True
            try:
                await asyncio.wait_for(self.context.close(), 2.5)
            except (Exception, asyncio.CancelledError):
                if error is None:
                    error = DriverError("cleanup", "context_close_failed")
        if self.browser is not None and not self._browser_close_attempted:
            self._browser_close_attempted = True
            try:
                await asyncio.wait_for(self.browser.close(), 3.0)
            except TimeoutError:
                browser_timeout = True
                if error is None:
                    error = DriverError("cleanup", "browser_close_failed")
            except (Exception, asyncio.CancelledError):
                if error is None:
                    error = DriverError("cleanup", "browser_close_failed")
        if self._playwright_started and not self._playwright_stop_attempted:
            self._playwright_stop_attempted = True
            try:
                await asyncio.wait_for(self.playwright.stop(), 3.0)
            except TimeoutError:
                playwright_timeout = True
                if error is None:
                    error = DriverError("cleanup", "playwright_stop_failed")
            except (Exception, asyncio.CancelledError):
                if error is None:
                    error = DriverError("cleanup", "playwright_stop_failed")
        if browser_timeout and playwright_timeout:
            # Bounded fallback for the Playwright driver process.  The
            # public Python Playwright API exposes no supported ownership
            # handle (pid or process object) for the driver it launches, so
            # no kill is attempted: never use private attributes, never scan
            # host processes, and never guess pids or process groups.  The
            # external POSIX coordinator independently verifies scoped
            # ownership (including browser descendants) via the private
            # profile tmpdir.  Report a definitive sanitized terminal
            # failure instead of claiming the driver was reaped.
            error = DriverError("cleanup", "playwright_driver_unsettled")
        return error

    async def _cleanup(self, *, required: bool) -> DriverError | None:
        cleanup_error: DriverError | None = None

        def record(error: DriverError | None) -> None:
            nonlocal cleanup_error
            if error is not None and cleanup_error is None:
                cleanup_error = error

        def fallback(exc: BaseException, code: str) -> None:
            if isinstance(exc, DriverError):
                record(exc)
            else:
                record(DriverError("cleanup", code))

        try:
            await self._stop_sampler()
        except (Exception, asyncio.CancelledError) as exc:
            fallback(exc, "sampler_stop_failed")
        try:
            await self._stop_scene()
        except (Exception, asyncio.CancelledError) as exc:
            fallback(exc, "stop_scene_failed")
        try:
            record(await self._settle_child(required=required))
        except (Exception, asyncio.CancelledError) as exc:
            fallback(exc, "child_settle_failed")
            try:
                await self._force_reap_child()
            except (Exception, asyncio.CancelledError):
                pass
        try:
            await self._settle_io_tasks()
        except (Exception, asyncio.CancelledError) as exc:
            fallback(exc, "io_settle_failed")
        try:
            record(await self._close_browser())
        except (Exception, asyncio.CancelledError) as exc:
            fallback(exc, "browser_close_failed")
        if required and cleanup_error is not None:
            self._set_error(cleanup_error.stage, cleanup_error.code)
        return cleanup_error

    def _build_summary(self) -> dict[str, Any]:
        if self.cadence is None:
            raise DriverError("finish", "invalid_span")
        cpu_values = [sample[0] for sample in self.resource_samples]
        rss_values = [sample[1] for sample in self.resource_samples]

        def aggregate(values: list[float] | list[int]) -> dict[str, Any] | None:
            if not values:
                return None
            return {
                "min": min(values),
                "mean": sum(values) / len(values),
                "max": max(values),
            }

        return {
            "ok": True,
            "scene": self.options.scene,
            "route": self.options.route,
            "profile": self.options.profile,
            "seed": self.options.seed,
            "encoder": dict(ENCODER_METADATA),
            "frames": self.rows,
            "transport": [receipt.as_json() for receipt in self.receipts],
            "legs": [leg.as_json() for leg in self.legs],
            "warmup": WARMUP_FRAMES,
            "cadence": dict(self.cadence),
            "resources": {
                "rust_child": {
                    "scope": "owned Rust probe child only",
                    "sample_hz": 4,
                    "sample_count": len(self.resource_samples),
                    "rss_kib": aggregate(rss_values),
                    "cpu_percent": aggregate(cpu_values),
                },
                "browser": {
                    "scope": "private headless Chrome context for this case",
                    "sampled": False,
                },
                "gpu": None,
                "notes": [
                    "RSS in KiB and CPU percent as reported by the system ps utility were sampled at up to 4 Hz for the owned Rust child only; no other processes were inspected.",
                    "Browser resource use was not sampled; GPU use is unknown and reported as null, not zero.",
                ],
            },
        }

    def _write_output(self) -> None:
        summary = self._build_summary()
        try:
            payload = (
                json.dumps(
                    summary, allow_nan=False, separators=(",", ":")
                )
                + "\n"
            ).encode("utf-8")
        except (TypeError, ValueError):
            raise DriverError("output", "serialize_failed") from None
        flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL
        if hasattr(os, "O_NOFOLLOW"):
            flags |= os.O_NOFOLLOW
        try:
            fd = os.open(self.output_path, flags, 0o600)
        except FileExistsError:
            raise DriverError("output", "already_exists") from None
        except OSError:
            raise DriverError("output", "open_failed") from None
        try:
            try:
                os.fchmod(fd, 0o600)
            except OSError:
                raise DriverError("output", "chmod_failed") from None
            view = memoryview(payload)
            while view:
                try:
                    written = os.write(fd, view)
                except OSError:
                    raise DriverError("output", "write_failed") from None
                if written <= 0:
                    raise DriverError("output", "write_failed")
                view = view[written:]
            try:
                os.fsync(fd)
            except OSError:
                raise DriverError("output", "write_failed") from None
        except BaseException:
            try:
                os.close(fd)
            except OSError:
                pass
            try:
                os.unlink(self.output_path)
            except OSError:
                pass
            raise
        try:
            os.close(fd)
        except OSError:
            try:
                os.unlink(self.output_path)
            except OSError:
                pass
            raise DriverError("output", "close_failed") from None

    async def _execute(self) -> None:
        await self._setup_browser()
        await self._spawn_child()
        await self._wait_for_ready()
        await self._start_scene()
        await self._poll_scene()
        await self._wait_for_child_finish()
        self._validate_final()

    async def run(self) -> int:
        try:
            self._preflight()
        except DriverError as exc:
            _emit_error(exc)
            return 1
        try:
            async with asyncio.timeout(CASE_TIMEOUT_SECONDS):
                await self._execute()
        except DriverError as exc:
            self._set_error(exc.stage, exc.code)
        except TimeoutError:
            self._set_error("timeout", "case_timeout")
        except asyncio.CancelledError:
            self._set_error("internal", "cancelled")
        except KeyboardInterrupt:
            self._set_error("interrupted", "keyboard_interrupt")
        except Exception:
            self._set_error("internal", "unexpected")

        required = self.error is None
        cleanup_error: DriverError | None = None
        try:
            cleanup_error = await self._cleanup(required=required)
        except asyncio.CancelledError:
            cleanup_error = DriverError("cleanup", "cleanup_cancelled")
            if required:
                self._set_error("cleanup", "cleanup_cancelled")
        except Exception:
            cleanup_error = DriverError("cleanup", "cleanup_failed")
            if required:
                self._set_error("cleanup", "cleanup_failed")
        if self.error is not None:
            _emit_error(self.error, self.error_detail)
            if not required and cleanup_error is not None:
                _emit_error(cleanup_error)
            probe_category = (
                self._stderr_probe_category or self._stdout_probe_category
            )
            if probe_category is not None:
                _emit_error(DriverError("probe", probe_category))
            return 1
        try:
            self._write_output()
        except DriverError as exc:
            _emit_error(exc)
            return 1
        except Exception:
            _emit_error(DriverError("output", "write_failed"))
            return 1
        return 0


async def _amain(options: Options) -> int:
    return await WanDriver(options).run()


def main() -> int:
    try:
        options = _parse_cli(sys.argv[1:])
    except DriverError as exc:
        _emit_error(exc)
        return 1
    try:
        return asyncio.run(_amain(options))
    except KeyboardInterrupt:
        _emit_error(DriverError("interrupted", "keyboard_interrupt"))
        return 130
    except Exception:
        _emit_error(DriverError("internal", "unexpected"))
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
