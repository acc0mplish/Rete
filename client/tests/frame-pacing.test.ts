import assert from "node:assert/strict";
import { test } from "node:test";
import * as rates from "../src/lib/frame-rates.ts";

// All timestamps and reported durations/thresholds are milliseconds.
// "present-callback" is a renderer callback proxy, not a claim about a physical display.
// "receive" is the fallback source; instances never merge samples across sources.

type Source = "present-callback" | "receive";
type ExcludedMode = "idle" | "background" | "reconnecting" | "unknown";

function assertFramePacingExport(): void {
  assert.equal(
    typeof rates.FramePacing,
    "function",
    "FramePacing must be exported from src/lib/frame-rates.ts",
  );
}

function create(source: Source = "present-callback", capacity?: number) {
  assertFramePacingExport();
  return capacity === undefined
    ? new rates.FramePacing(source)
    : new rates.FramePacing(source, capacity);
}

test("starts unknown with no episodes and an empty snapshot", () => {
  const pacing = create("present-callback");
  assert.deepEqual(pacing.snapshot(0), {
    source: "present-callback",
    mode: "unknown",
    thresholdMs: null,
    intervalSamples: 0,
    p95Ms: null,
    p99Ms: null,
    freezeCount: null,
    frozenMs: null,
    ongoingMs: null,
    lastRecoveredGapMs: null,
    excluded: { idle: 0, background: 0, reconnecting: 0, unknown: 0 },
  });
});

test("validates source and positive bounded integer capacity", () => {
  assertFramePacingExport();
  for (const source of ["display", "", "PRESENT-CALLBACK"]) {
    assert.throws(() => new rates.FramePacing(source as unknown as Source));
  }
  const invalidCapacities = [0, -1, 1.5, 4097, Number.NaN, Infinity, -Infinity, null as unknown as number];
  for (const capacity of invalidCapacities) {
    assert.throws(() => new rates.FramePacing("present-callback", capacity));
  }
  assert.equal(create("receive", 1).snapshot(0).source, "receive");
  assert.equal(create("present-callback", 4096).snapshot(0).source, "present-callback");
  assert.equal(create("receive").snapshot(0).source, "receive");
});

test("uses max(100, 3000/fps) thresholds and strictly greater freeze boundary", () => {
  for (const [fps, threshold, boundaryGap, excess] of [
    [30, 100, 100, 1],
    [20, 150, 150, 1],
    [60, 100, 100, 1],
  ] as const) {
    const pacing = create();
    pacing.configure(0, "active", fps);
    assert.equal(pacing.snapshot(0).thresholdMs, threshold);
    pacing.frame(0);
    pacing.frame(boundaryGap);
    let snapshot = pacing.snapshot(boundaryGap);
    assert.equal(snapshot.thresholdMs, threshold);
    assert.equal(snapshot.intervalSamples, 1);
    assert.equal(snapshot.freezeCount, 0);
    assert.equal(snapshot.frozenMs, 0);
    assert.equal(snapshot.ongoingMs, 0);
    assert.equal(snapshot.lastRecoveredGapMs, null);
    const next = boundaryGap * 2 + excess;
    pacing.frame(next);
    snapshot = pacing.snapshot(next);
    assert.equal(snapshot.intervalSamples, 2);
    assert.equal(snapshot.freezeCount, 1);
    assert.equal(snapshot.frozenMs, excess);
    assert.equal(snapshot.ongoingMs, 0);
    assert.equal(snapshot.lastRecoveredGapMs, boundaryGap + excess);
  }
});

test("is active only with a finite positive actual negotiated rate", () => {
  const pacing = create();
  pacing.configure(0, "active", 24);
  assert.equal(pacing.snapshot(0).mode, "active");
  assert.equal(pacing.snapshot(0).thresholdMs, 125);
  pacing.frame(0);
  pacing.frame(100);
  assert.equal(pacing.snapshot(100).intervalSamples, 1);
  pacing.configure(110, "active", null);
  let snapshot = pacing.snapshot(110);
  assert.equal(snapshot.mode, "unknown");
  assert.equal(snapshot.thresholdMs, null);
  assert.equal(snapshot.excluded.unknown, 1);
  assert.equal(snapshot.intervalSamples, 1);
  assert.equal(snapshot.freezeCount, 0);
  assert.equal(snapshot.frozenMs, 0);
  assert.equal(snapshot.ongoingMs, null);
  pacing.frame(120);
  pacing.frame(140);
  assert.equal(pacing.snapshot(140).intervalSamples, 1);

  for (const fps of [0, -30, Number.NaN, Infinity, -Infinity]) {
    const probe = create();
    probe.configure(0, "active", 30);
    probe.frame(0);
    probe.frame(100);
    probe.configure(110, "active", fps);
    snapshot = probe.snapshot(110);
    assert.equal(snapshot.mode, "unknown");
    assert.equal(snapshot.thresholdMs, null);
    assert.equal(snapshot.excluded.unknown, 1);
    assert.equal(snapshot.intervalSamples, 1);
    assert.equal(snapshot.ongoingMs, null);
    probe.frame(120);
    probe.frame(220);
    assert.equal(probe.snapshot(220).intervalSamples, 1);
  }
});

test("counts an open freeze once, updates its excess, and recovers it once", () => {
  const pacing = create();
  pacing.configure(0, "active", 20);
  pacing.frame(0);
  let snapshot = pacing.snapshot(0);
  assert.equal(snapshot.intervalSamples, 0);
  assert.equal(snapshot.p95Ms, null);
  assert.equal(snapshot.p99Ms, null);
  assert.equal(snapshot.freezeCount, null);
  assert.equal(snapshot.frozenMs, null);
  assert.equal(snapshot.ongoingMs, null);
  assert.equal(snapshot.lastRecoveredGapMs, null);

  pacing.frame(100);
  snapshot = pacing.snapshot(100);
  assert.equal(snapshot.intervalSamples, 1);
  assert.equal(snapshot.freezeCount, 0);
  assert.equal(snapshot.frozenMs, 0);
  assert.equal(snapshot.ongoingMs, 0);
  assert.equal(snapshot.lastRecoveredGapMs, null);

  snapshot = pacing.snapshot(250); // Exactly 150 ms is not a freeze.
  assert.equal(snapshot.ongoingMs, 0);
  assert.equal(snapshot.freezeCount, 0);
  assert.equal(snapshot.frozenMs, 0);

  snapshot = pacing.snapshot(251);
  assert.equal(snapshot.intervalSamples, 1);
  assert.equal(snapshot.freezeCount, 1);
  assert.equal(snapshot.frozenMs, 1);
  assert.equal(snapshot.ongoingMs, 1);
  assert.equal(snapshot.lastRecoveredGapMs, null);
  assert.deepEqual(pacing.snapshot(251), snapshot);

  snapshot = pacing.snapshot(300);
  assert.equal(snapshot.freezeCount, 1);
  assert.equal(snapshot.frozenMs, 50);
  assert.equal(snapshot.ongoingMs, 50);
  assert.equal(snapshot.lastRecoveredGapMs, null);
  assert.deepEqual(pacing.snapshot(300), snapshot);

  pacing.frame(301);
  snapshot = pacing.snapshot(301);
  assert.equal(snapshot.intervalSamples, 2);
  assert.equal(snapshot.freezeCount, 1);
  assert.equal(snapshot.frozenMs, 51);
  assert.equal(snapshot.ongoingMs, 0);
  assert.equal(snapshot.lastRecoveredGapMs, 201);

  snapshot = pacing.snapshot(501);
  assert.equal(snapshot.freezeCount, 2);
  assert.equal(snapshot.frozenMs, 101);
  assert.equal(snapshot.ongoingMs, 50);
  assert.equal(snapshot.lastRecoveredGapMs, 201);
  assert.deepEqual(pacing.snapshot(501), snapshot);

  pacing.frame(601);
  snapshot = pacing.snapshot(601);
  assert.equal(snapshot.intervalSamples, 3);
  assert.equal(snapshot.freezeCount, 2);
  assert.equal(snapshot.frozenMs, 201);
  assert.equal(snapshot.ongoingMs, 0);
  assert.equal(snapshot.lastRecoveredGapMs, 300);
});

test("demonstrates an open freeze before any closed interval and closes it once", () => {
  const pacing = create();
  pacing.configure(0, "active", 30);
  pacing.frame(0);
  let snapshot = pacing.snapshot(101);
  assert.equal(snapshot.intervalSamples, 0);
  assert.equal(snapshot.p95Ms, null);
  assert.equal(snapshot.p99Ms, null);
  assert.equal(snapshot.freezeCount, 1);
  assert.equal(snapshot.frozenMs, 1);
  assert.equal(snapshot.ongoingMs, 1);
  assert.equal(snapshot.lastRecoveredGapMs, null);
  assert.deepEqual(pacing.snapshot(101), snapshot);

  pacing.frame(102);
  snapshot = pacing.snapshot(102);
  assert.equal(snapshot.intervalSamples, 1);
  assert.equal(snapshot.p95Ms, 102);
  assert.equal(snapshot.p99Ms, 102);
  assert.equal(snapshot.freezeCount, 1);
  assert.equal(snapshot.frozenMs, 2);
  assert.equal(snapshot.ongoingMs, 0);
  assert.equal(snapshot.lastRecoveredGapMs, 102);
});

test("truncates a mature open gap once on exclusion and does not bridge", () => {
  const pacing = create();
  pacing.configure(0, "active", 20);
  pacing.frame(0);
  pacing.frame(100);
  let snapshot = pacing.snapshot(300);
  assert.equal(snapshot.freezeCount, 1);
  assert.equal(snapshot.frozenMs, 50);
  assert.equal(snapshot.ongoingMs, 50);

  pacing.configure(350, "idle", 20);
  snapshot = pacing.snapshot(350);
  assert.equal(snapshot.mode, "idle");
  assert.deepEqual(snapshot.excluded, { idle: 1, background: 0, reconnecting: 0, unknown: 0 });
  assert.equal(snapshot.intervalSamples, 1);
  assert.equal(snapshot.p95Ms, 100);
  assert.equal(snapshot.p99Ms, 100);
  assert.equal(snapshot.freezeCount, 1);
  assert.equal(snapshot.frozenMs, 100);
  assert.equal(snapshot.ongoingMs, null);
  assert.equal(snapshot.lastRecoveredGapMs, null);

  pacing.configure(400, "idle", 20);
  pacing.frame(450);
  snapshot = pacing.snapshot(1000);
  assert.equal(snapshot.mode, "idle");
  assert.equal(snapshot.excluded.idle, 1);
  assert.equal(snapshot.intervalSamples, 1);
  assert.equal(snapshot.freezeCount, 1);
  assert.equal(snapshot.frozenMs, 100);
  assert.equal(snapshot.ongoingMs, null);
  assert.equal(snapshot.lastRecoveredGapMs, null);

  pacing.configure(1001, "active", 20);
  pacing.frame(1001);
  pacing.frame(1151);
  snapshot = pacing.snapshot(1151);
  assert.equal(snapshot.mode, "active");
  assert.equal(snapshot.intervalSamples, 2);
  assert.equal(snapshot.p95Ms, 150);
  assert.equal(snapshot.p99Ms, 150);
  assert.equal(snapshot.freezeCount, 1);
  assert.equal(snapshot.frozenMs, 100);
  assert.equal(snapshot.ongoingMs, 0);
  assert.equal(snapshot.lastRecoveredGapMs, null);
  assert.equal(snapshot.excluded.idle, 1);
});

test("truncates a mature open gap at the old threshold on rate change", () => {
  const pacing = create();
  pacing.configure(0, "active", 20);
  pacing.frame(0);
  pacing.frame(100);

  pacing.configure(300, "active", 30); // Old gap 200 ms exceeds the old 150 ms threshold.
  let snapshot = pacing.snapshot(300);
  assert.equal(snapshot.mode, "active");
  assert.equal(snapshot.thresholdMs, 100);
  assert.equal(snapshot.intervalSamples, 1);
  assert.equal(snapshot.freezeCount, 1);
  assert.equal(snapshot.frozenMs, 50);
  assert.equal(snapshot.ongoingMs, null);
  assert.equal(snapshot.lastRecoveredGapMs, null);

  pacing.frame(360); // First frame at the new rate is a fresh baseline.
  snapshot = pacing.snapshot(360);
  assert.equal(snapshot.intervalSamples, 1);
  assert.equal(snapshot.ongoingMs, 0);

  pacing.frame(460); // 100 ms equals the new threshold.
  snapshot = pacing.snapshot(460);
  assert.equal(snapshot.intervalSamples, 2);
  assert.equal(snapshot.p95Ms, 100);
  assert.equal(snapshot.p99Ms, 100);
  assert.equal(snapshot.freezeCount, 1);
  assert.equal(snapshot.frozenMs, 50);
  assert.equal(snapshot.ongoingMs, 0);
  assert.equal(snapshot.lastRecoveredGapMs, null);

  const steady = create();
  steady.configure(0, "active", 20);
  steady.frame(0);
  steady.frame(100);
  steady.configure(120, "active", 20); // Same rate must not reset or break continuity.
  steady.frame(250); // 150 ms from the previous frame, exactly at threshold.
  snapshot = steady.snapshot(250);
  assert.equal(snapshot.intervalSamples, 2);
  assert.equal(snapshot.freezeCount, 0);
  assert.equal(snapshot.frozenMs, 0);
  assert.equal(snapshot.ongoingMs, 0);
  assert.equal(snapshot.lastRecoveredGapMs, null);
});

test("starts no freeze evidence during cold excluded episodes and counts entries once", () => {
  const excludedModes: readonly ExcludedMode[] = ["idle", "background", "reconnecting", "unknown"];
  for (const mode of excludedModes) {
    const pacing = create();
    pacing.configure(0, "active", 30);
    pacing.configure(10, mode, 30);
    let snapshot = pacing.snapshot(1000);
    assert.equal(snapshot.mode, mode);
    assert.deepEqual(snapshot.excluded, {
      idle: mode === "idle" ? 1 : 0,
      background: mode === "background" ? 1 : 0,
      reconnecting: mode === "reconnecting" ? 1 : 0,
      unknown: mode === "unknown" ? 1 : 0,
    });
    assert.equal(snapshot.intervalSamples, 0);
    assert.equal(snapshot.p95Ms, null);
    assert.equal(snapshot.p99Ms, null);
    assert.equal(snapshot.freezeCount, null);
    assert.equal(snapshot.frozenMs, null);
    assert.equal(snapshot.ongoingMs, null);
    assert.equal(snapshot.lastRecoveredGapMs, null);
    pacing.configure(2000, mode, 30);
    snapshot = pacing.snapshot(2000);
    assert.equal(snapshot.excluded[mode], 1);
    assert.equal(snapshot.intervalSamples, 0);
    assert.equal(snapshot.freezeCount, null);
  }
});

test("counts each excluded mode once and retains completed active data without bridging", () => {
  const pacing = create();
  pacing.configure(0, "active", 30);
  pacing.frame(0);
  pacing.frame(100);
  let snapshot = pacing.snapshot(100);
  assert.equal(snapshot.intervalSamples, 1);
  assert.equal(snapshot.p95Ms, 100);
  assert.equal(snapshot.p99Ms, 100);
  assert.equal(snapshot.freezeCount, 0);
  assert.equal(snapshot.frozenMs, 0);

  pacing.configure(110, "idle", 30);
  pacing.configure(120, "idle", 30);
  snapshot = pacing.snapshot(120);
  assert.equal(snapshot.mode, "idle");
  assert.deepEqual(snapshot.excluded, { idle: 1, background: 0, reconnecting: 0, unknown: 0 });
  assert.equal(snapshot.intervalSamples, 1);
  assert.equal(snapshot.p95Ms, 100);
  assert.equal(snapshot.ongoingMs, null);

  pacing.configure(130, "background", 30);
  pacing.configure(140, "background", 30);
  snapshot = pacing.snapshot(140);
  assert.equal(snapshot.mode, "background");
  assert.deepEqual(snapshot.excluded, { idle: 1, background: 1, reconnecting: 0, unknown: 0 });

  pacing.configure(150, "reconnecting", 30);
  pacing.configure(160, "reconnecting", 30);
  pacing.frame(170);
  pacing.frame(180);
  pacing.configure(500, "reconnecting", 30);
  snapshot = pacing.snapshot(500);
  assert.equal(snapshot.mode, "reconnecting");
  assert.deepEqual(snapshot.excluded, { idle: 1, background: 1, reconnecting: 1, unknown: 0 });
  assert.equal(snapshot.intervalSamples, 1);
  assert.equal(snapshot.freezeCount, 0);
  assert.equal(snapshot.frozenMs, 0);
  assert.equal(snapshot.ongoingMs, null);

  pacing.configure(510, "unknown", 30);
  pacing.configure(520, "unknown", 30);
  snapshot = pacing.snapshot(520);
  assert.equal(snapshot.mode, "unknown");
  assert.deepEqual(snapshot.excluded, { idle: 1, background: 1, reconnecting: 1, unknown: 1 });
  assert.equal(snapshot.ongoingMs, null);

  pacing.configure(530, "active", 30);
  pacing.frame(530);
  pacing.frame(630);
  snapshot = pacing.snapshot(630);
  assert.equal(snapshot.mode, "active");
  assert.equal(snapshot.thresholdMs, 100);
  assert.equal(snapshot.intervalSamples, 2);
  assert.equal(snapshot.p95Ms, 100);
  assert.equal(snapshot.p99Ms, 100);
  assert.equal(snapshot.freezeCount, 0);
  assert.equal(snapshot.frozenMs, 0);
  assert.equal(snapshot.ongoingMs, 0);
  assert.equal(snapshot.lastRecoveredGapMs, null);
  assert.deepEqual(snapshot.excluded, { idle: 1, background: 1, reconnecting: 1, unknown: 1 });
});

test("keeps presentation and receive sources independent", () => {
  const presented = create("present-callback");
  const received = create("receive");
  assert.equal(presented.snapshot(0).source, "present-callback");
  assert.equal(received.snapshot(0).source, "receive");

  presented.configure(0, "active", 20); // 150 ms threshold.
  received.configure(0, "active", 30); // 100 ms threshold.
  presented.frame(0);
  received.frame(0);
  presented.frame(100);
  received.frame(101);
  presented.frame(200);
  received.frame(202);
  presented.frame(300);
  presented.frame(400);

  const presentation = presented.snapshot(400);
  const receipt = received.snapshot(202);
  assert.equal(presentation.source, "present-callback");
  assert.equal(presentation.thresholdMs, 150);
  assert.equal(presentation.intervalSamples, 4);
  assert.equal(presentation.p95Ms, 100);
  assert.equal(presentation.p99Ms, 100);
  assert.equal(presentation.freezeCount, 0);
  assert.equal(presentation.frozenMs, 0);
  assert.equal(presentation.ongoingMs, 0);
  assert.equal(presentation.lastRecoveredGapMs, null);
  assert.equal(receipt.source, "receive");
  assert.equal(receipt.thresholdMs, 100);
  assert.equal(receipt.intervalSamples, 2);
  assert.equal(receipt.p95Ms, 101);
  assert.equal(receipt.p99Ms, 101);
  assert.equal(receipt.freezeCount, 2);
  assert.equal(receipt.frozenMs, 2);
  assert.equal(receipt.ongoingMs, 0);
  assert.equal(receipt.lastRecoveredGapMs, 101);
});

test("reports nearest-rank p95 and p99 over only the last capacity intervals", () => {
  const pacing = create("present-callback", 20);
  pacing.configure(0, "active", 10); // 300 ms threshold; every gap stays below it.
  let at = 0;
  pacing.frame(at);
  const firstWindow = [1, 18, 3, 20, 5, 16, 7, 14, 9, 12, 11, 10, 13, 8, 15, 6, 17, 4, 19, 2];
  for (const gap of firstWindow) {
    at += gap;
    pacing.frame(at);
  }
  let snapshot = pacing.snapshot(at);
  assert.equal(snapshot.intervalSamples, 20);
  assert.equal(snapshot.p95Ms, 19);
  assert.equal(snapshot.p99Ms, 20);
  assert.equal(snapshot.freezeCount, 0);
  assert.equal(snapshot.frozenMs, 0);
  assert.equal(snapshot.ongoingMs, 0);

  at += 21;
  pacing.frame(at);
  snapshot = pacing.snapshot(at);
  assert.equal(snapshot.intervalSamples, 20);
  assert.equal(snapshot.p95Ms, 20);
  assert.equal(snapshot.p99Ms, 21);
  assert.equal(snapshot.freezeCount, 0);
  assert.equal(snapshot.frozenMs, 0);
});

test("ignores invalid, duplicate, and out-of-order frames without regressing the clock", () => {
  const pacing = create();
  pacing.configure(0, "active", 20);
  pacing.frame(-10);
  pacing.frame(Number.NaN);
  pacing.frame(Infinity);
  pacing.frame(-Infinity);
  let snapshot = pacing.snapshot(0);
  assert.equal(snapshot.intervalSamples, 0);
  assert.equal(snapshot.freezeCount, null);
  assert.equal(snapshot.frozenMs, null);
  assert.equal(snapshot.ongoingMs, null);

  pacing.frame(100);
  snapshot = pacing.snapshot(100);
  assert.equal(snapshot.intervalSamples, 0);
  assert.equal(snapshot.p95Ms, null);
  assert.equal(snapshot.p99Ms, null);
  assert.equal(snapshot.ongoingMs, null);

  pacing.frame(100); // Duplicate.
  pacing.frame(90); // Out of order.
  pacing.frame(99);
  pacing.frame(Number.NaN);
  pacing.frame(Infinity);
  pacing.frame(-5);
  snapshot = pacing.snapshot(100);
  assert.equal(snapshot.intervalSamples, 0);
  assert.equal(snapshot.lastRecoveredGapMs, null);

  pacing.frame(200);
  pacing.frame(200);
  pacing.frame(150);
  pacing.frame(199);
  pacing.frame(Number.NaN);
  snapshot = pacing.snapshot(200);
  assert.equal(snapshot.intervalSamples, 1);
  assert.equal(snapshot.p95Ms, 100);
  assert.equal(snapshot.p99Ms, 100);
  assert.equal(snapshot.freezeCount, 0);
  assert.equal(snapshot.frozenMs, 0);
  assert.equal(snapshot.ongoingMs, 0);

  pacing.frame(300);
  pacing.frame(300);
  pacing.frame(250);
  snapshot = pacing.snapshot(300);
  assert.equal(snapshot.intervalSamples, 2);
  assert.equal(snapshot.p95Ms, 100);
  assert.equal(snapshot.p99Ms, 100);
  assert.equal(snapshot.freezeCount, 0);
  assert.equal(snapshot.frozenMs, 0);

  pacing.frame(401);
  snapshot = pacing.snapshot(401);
  assert.equal(snapshot.intervalSamples, 3);
  assert.equal(snapshot.p95Ms, 101);
  assert.equal(snapshot.p99Ms, 101);
  assert.equal(snapshot.freezeCount, 0);
  assert.equal(snapshot.frozenMs, 0);
  assert.equal(snapshot.lastRecoveredGapMs, null);

  const clocked = create();
  clocked.configure(0, "active", 30); // 100 ms threshold.
  clocked.frame(1000);
  clocked.frame(1100);
  clocked.configure(900, "active", 30); // Older transition timestamp must not rewind the frame clock.
  clocked.frame(1200);
  snapshot = clocked.snapshot(1200);
  assert.equal(snapshot.intervalSamples, 2);
  assert.equal(snapshot.p95Ms, 100);
  assert.equal(snapshot.p99Ms, 100);
  assert.equal(snapshot.freezeCount, 0);
  assert.equal(snapshot.frozenMs, 0);
  assert.equal(snapshot.lastRecoveredGapMs, null);
});

const zeroExcluded = { idle: 0, background: 0, reconnecting: 0, unknown: 0 };
const activeIdle = {
  source: "present-callback", mode: "active", thresholdMs: 100, intervalSamples: 0,
  p95Ms: null, p99Ms: null, freezeCount: null, frozenMs: null, ongoingMs: null,
  lastRecoveredGapMs: null, excluded: zeroExcluded };

test("ignores a stale opposite-mode idle transition after active frames", () => {
  const pacing = create();
  pacing.configure(1000, "active", 30);
  pacing.frame(1100);
  pacing.configure(900, "idle", 30); // Stale transition timestamp must not enter idle.
  const stale = pacing.snapshot(1100);
  assert.equal(stale.mode, "active");
  assert.deepEqual(stale, activeIdle);
  pacing.frame(1200);
  const resumed = pacing.snapshot(1200);
  assert.equal(resumed.p95Ms, 100);
  assert.deepEqual(resumed, { ...activeIdle, intervalSamples: 1, p95Ms: 100, p99Ms: 100,
    freezeCount: 0, frozenMs: 0, ongoingMs: 0 });
});

test("ignores a stale opposite-mode active transition so background frames stay excluded", () => {
  const pacing = create();
  pacing.configure(1000, "background", 30);
  pacing.frame(1100);
  pacing.configure(900, "active", 30); // Stale opposite-mode transition must not accept frames.
  const expected = { intervalSamples: 0, p95Ms: null, p99Ms: null, freezeCount: null,
    frozenMs: null, ongoingMs: null, lastRecoveredGapMs: null };
  const check = (at: number) => {
    const s = pacing.snapshot(at);
    assert.equal(s.mode, "background");
    assert.deepEqual(s.excluded, { idle: 0, background: 1, reconnecting: 0, unknown: 0 });
    assert.deepEqual({ intervalSamples: s.intervalSamples, p95Ms: s.p95Ms, p99Ms: s.p99Ms,
      freezeCount: s.freezeCount, frozenMs: s.frozenMs, ongoingMs: s.ongoingMs,
      lastRecoveredGapMs: s.lastRecoveredGapMs }, expected);
  };
  check(1100);
  pacing.frame(1200);
  check(1200);
});

test("ignores negative configuration timestamps without mutating state", () => {
  const pacing = create();
  pacing.configure(1000, "active", 30);
  pacing.frame(1100);
  assert.deepEqual(pacing.snapshot(1100), activeIdle);
  for (const at of [-1, -0.5, -1000.25, Number.NEGATIVE_INFINITY]) {
    pacing.configure(at, "idle", 20);
    assert.deepEqual(pacing.snapshot(1100), activeIdle);
  }
  pacing.frame(1200);
  const resumed = pacing.snapshot(1200);
  assert.equal(resumed.mode, "active");
  assert.equal(resumed.intervalSamples, 1);
  assert.deepEqual(resumed, { ...activeIdle, intervalSamples: 1, p95Ms: 100, p99Ms: 100,
    freezeCount: 0, frozenMs: 0, ongoingMs: 0 });
});

test("invalid snapshots and stale input do not erase an open freeze", () => {
  const pacing = create();
  pacing.configure(0, "active", 30);
  pacing.frame(0);
  pacing.frame(50);
  const open = { ...activeIdle, intervalSamples: 1, p95Ms: 50, p99Ms: 50,
    freezeCount: 1, frozenMs: 150, ongoingMs: 150 };
  const first = pacing.snapshot(300);
  assert.equal(first.ongoingMs, 150);
  assert.equal(first.freezeCount, 1);
  assert.deepEqual(first, open);
  for (const at of [100, Number.NaN, Number.POSITIVE_INFINITY]) {
    assert.deepEqual(pacing.snapshot(at), open);
    assert.deepEqual(pacing.snapshot(300), open);
  }
  pacing.frame(100); // Older than the valid snapshot clock at 300.
  pacing.configure(200, "idle", 30); // Stale opposite-mode transition.
  assert.deepEqual(pacing.snapshot(300), open);
  pacing.frame(350); // Closes the single 300 ms gap from frame(50).
  const recovered = pacing.snapshot(350);
  assert.equal(recovered.ongoingMs, 0);
  assert.equal(recovered.lastRecoveredGapMs, 300);
  assert.deepEqual(recovered, { ...open, intervalSamples: 2, p95Ms: 300, p99Ms: 300,
    frozenMs: 200, ongoingMs: 0, lastRecoveredGapMs: 300 });
});

test("keeps ongoingMs null after idle-to-active until a fresh frame baseline", () => {
  const pacing = create();
  pacing.configure(0, "active", 30);
  pacing.frame(0);
  pacing.frame(100);
  pacing.frame(250);
  const recovered = { ...activeIdle, intervalSamples: 2, p95Ms: 150, p99Ms: 150,
    freezeCount: 1, frozenMs: 50, ongoingMs: 0, lastRecoveredGapMs: 150 };
  assert.deepEqual(pacing.snapshot(250), recovered);
  const idleExcluded = { idle: 1, background: 0, reconnecting: 0, unknown: 0 };
  pacing.configure(300, "idle", 30);
  const idle = pacing.snapshot(350);
  assert.equal(idle.mode, "idle");
  assert.equal(idle.ongoingMs, null);
  assert.deepEqual(idle.excluded, idleExcluded);
  assert.deepEqual({ intervalSamples: idle.intervalSamples, p95Ms: idle.p95Ms, p99Ms: idle.p99Ms,
    freezeCount: idle.freezeCount, frozenMs: idle.frozenMs,
    lastRecoveredGapMs: idle.lastRecoveredGapMs },
    { intervalSamples: 2, p95Ms: 150, p99Ms: 150, freezeCount: 1, frozenMs: 50, lastRecoveredGapMs: 150 });
  pacing.configure(400, "active", 30);
  const resumed = pacing.snapshot(440);
  assert.equal(resumed.ongoingMs, null);
  assert.deepEqual(resumed, { ...recovered, ongoingMs: null, excluded: idleExcluded });
  pacing.frame(450); // Fresh baseline for the new active episode.
  assert.deepEqual(pacing.snapshot(450), { ...recovered, excluded: idleExcluded });
});

test("reset erases evidence and transitions while preserving source and capacity", () => {
  const pacing = create("receive", 3);
  pacing.configure(0, "active", 20);
  pacing.frame(0);
  pacing.frame(200);
  pacing.configure(250, "idle", 20);
  let snapshot = pacing.snapshot(300);
  assert.equal(snapshot.intervalSamples, 1);
  assert.equal(snapshot.freezeCount, 1);
  assert.equal(snapshot.frozenMs, 50);
  assert.equal(snapshot.lastRecoveredGapMs, 200);
  assert.equal(snapshot.excluded.idle, 1);

  pacing.reset();
  snapshot = pacing.snapshot(300);
  assert.deepEqual(snapshot, {
    source: "receive",
    mode: "unknown",
    thresholdMs: null,
    intervalSamples: 0,
    p95Ms: null,
    p99Ms: null,
    freezeCount: null,
    frozenMs: null,
    ongoingMs: null,
    lastRecoveredGapMs: null,
    excluded: { idle: 0, background: 0, reconnecting: 0, unknown: 0 },
  });

  pacing.configure(400, "active", 20);
  pacing.frame(400);
  pacing.frame(550);
  pacing.frame(701);
  pacing.frame(852);
  pacing.frame(1003);
  snapshot = pacing.snapshot(1003);
  assert.equal(snapshot.intervalSamples, 3);
  assert.equal(snapshot.p95Ms, 151);
  assert.equal(snapshot.p99Ms, 151);
  assert.equal(snapshot.freezeCount, 3);
  assert.equal(snapshot.frozenMs, 3);
  assert.equal(snapshot.ongoingMs, 0);
  assert.equal(snapshot.lastRecoveredGapMs, 151);
  assert.deepEqual(snapshot.excluded, { idle: 0, background: 0, reconnecting: 0, unknown: 0 });
});
