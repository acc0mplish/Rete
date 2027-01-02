import { test } from "node:test";
import assert from "node:assert/strict";
import * as pacing from "../src/lib/frame-pacing.ts";

type Visibility = "visible" | "background" | "reconnecting";
type Source = "receive" | "present-callback";
type PulseMode = "active" | "idle" | "unknown";
type Pulse = {
  version: 1;
  epoch: number;
  sequence: number;
  firstSeq: number;
  mode: PulseMode;
  appliedFps: number | null;
  remainingMs: number;
};
type Snap = { generation: number | null; presentation: pacing.FramePacingSnapshot; reception: pacing.FramePacingSnapshot };
type ReceiverApi = {
  begin(atMs: number, localEpoch: number): void;
  visibility(atMs: number, localEpoch: number, state: Visibility): void;
  pulse(atMs: number, localEpoch: number, evidence: Pulse, ageMs: number): void;
  frame(atMs: number, localEpoch: number, source: Source, stream: number, wireSeq: number): void;
  snapshot(atMs: number): Snap;
};
type ReceiverCtor = new (capacity?: number) => ReceiverApi;

function makeReceiver(capacity?: number): ReceiverApi {
  const ctor = (pacing as unknown as Record<string, unknown>)["FramePacingReceiver"];
  assert.equal(typeof ctor, "function", "FramePacingReceiver must be exported");
  return capacity === undefined ? new (ctor as ReceiverCtor)() : new (ctor as ReceiverCtor)(capacity);
}

function heartbeat(sequence: number, overrides: Record<string, unknown> = {}): Pulse {
  return {
    version: 1,
    epoch: 1,
    sequence,
    firstSeq: 1,
    mode: "active",
    appliedFps: 20,
    remainingMs: 5_000,
    ...overrides,
  } as unknown as Pulse;
}

function frame(r: ReceiverApi, atMs: number, localEpoch: number, source: Source, wireSeq: number, stream = 0): void {
  r.frame(atMs, localEpoch, source, stream, wireSeq);
}

function assertPristine(stream: pacing.FramePacingSnapshot): void {
  assert.equal(stream.mode, "unknown");
  assert.equal(stream.thresholdMs, null);
  assert.equal(stream.intervalSamples, 0);
  assert.equal(stream.p95Ms, null);
  assert.equal(stream.p99Ms, null);
  assert.equal(stream.freezeCount, null);
  assert.equal(stream.frozenMs, null);
  assert.equal(stream.ongoingMs, null);
  assert.equal(stream.lastRecoveredGapMs, null);
}

test("exports FramePacingReceiver with the existing snapshot shape and instance-local state", () => {
  const first = makeReceiver(4);
  const empty = first.snapshot(0);
  assert.equal(empty.generation, null);
  assert.equal(empty.presentation.source, "present-callback");
  assert.equal(empty.reception.source, "receive");
  for (const stream of [empty.presentation, empty.reception]) {
    assertPristine(stream);
    assert.deepEqual(stream.excluded, { idle: 0, background: 0, reconnecting: 0, unknown: 0 });
  }
  first.begin(100, 1);
  first.pulse(100, 1, heartbeat(1), 0);
  frame(first, 100, 1, "present-callback", 1);
  frame(first, 110, 1, "present-callback", 2);
  const active = first.snapshot(120);
  assert.equal(active.generation, 1);
  assert.equal(active.presentation.intervalSamples, 1);
  const isolatedReceiver = makeReceiver();
  isolatedReceiver.begin(0, 1);
  const isolated = isolatedReceiver.snapshot(10);
  assert.equal(isolated.generation, 1);
  assertPristine(isolated.presentation);
  assertPristine(isolated.reception);
});

test("frames alone never manufacture activity or samples before the first applied pulse", () => {
  const r = makeReceiver();
  r.begin(0, 1);
  frame(r, 0, 1, "present-callback", 1);
  frame(r, 0, 1, "receive", 1);
  frame(r, 10, 1, "present-callback", 2);
  frame(r, 15, 1, "receive", 2);
  const idle = r.snapshot(20);
  assert.equal(idle.generation, 1);
  assertPristine(idle.presentation);
  assertPristine(idle.reception);
  r.pulse(50, 1, heartbeat(1, { firstSeq: 3 }), 0);
  const armed = r.snapshot(60);
  assert.equal(armed.presentation.mode, "active");
  assert.equal(armed.reception.mode, "active");
  assert.equal(armed.presentation.intervalSamples, 0);
  assert.equal(armed.reception.intervalSamples, 0);
  frame(r, 60, 1, "present-callback", 3);
  frame(r, 90, 1, "present-callback", 4);
  const sample = r.snapshot(100);
  assert.equal(sample.presentation.mode, "active");
  assert.equal(sample.presentation.intervalSamples, 1);
  assert.equal(sample.presentation.p95Ms, 30);
  assert.equal(sample.reception.intervalSamples, 0);
  assert.equal(sample.reception.p95Ms, null);
});

test("accepts v1 unknown, idle, and active modes at the contract bounds, including firstSeq 0", () => {
  const r = makeReceiver();
  r.begin(0, 1);
  r.pulse(0, 1, heartbeat(1, { mode: "active", appliedFps: 1, firstSeq: 0 }), 0);
  assert.equal(r.snapshot(10).presentation.mode, "active");
  assert.equal(r.snapshot(10).presentation.thresholdMs, 3_000);
  frame(r, 10, 1, "present-callback", 0);
  frame(r, 20, 1, "present-callback", 1);
  r.pulse(30, 1, heartbeat(2, { mode: "idle", appliedFps: 1, firstSeq: 0 }), 0);
  frame(r, 32, 1, "present-callback", 2);
  frame(r, 34, 1, "present-callback", 3);
  const idle = r.snapshot(35);
  assert.equal(idle.presentation.mode, "idle");
  assert.equal(idle.presentation.thresholdMs, null);
  assert.equal(idle.presentation.intervalSamples, 1);
  r.pulse(40, 1, heartbeat(3, { mode: "unknown", appliedFps: null, firstSeq: 0 }), 0);
  frame(r, 50, 1, "present-callback", 4);
  frame(r, 70, 1, "present-callback", 5);
  const unknown = r.snapshot(75);
  assert.equal(unknown.presentation.mode, "unknown");
  assert.equal(unknown.presentation.intervalSamples, 1);
  r.pulse(100, 1, heartbeat(1, { epoch: 2, mode: "active", appliedFps: 120, firstSeq: 0 }), 0);
  const replaced = r.snapshot(105);
  assert.equal(replaced.presentation.mode, "active");
  assert.equal(replaced.presentation.thresholdMs, 100);
  assert.equal(replaced.presentation.intervalSamples, 0);
  frame(r, 110, 1, "present-callback", 0);
  frame(r, 120, 1, "present-callback", 1);
  const resumed = r.snapshot(125);
  assert.equal(resumed.presentation.thresholdMs, 100);
  assert.equal(resumed.presentation.intervalSamples, 1);
  assert.equal(resumed.presentation.p95Ms, 10);
});

test("ignores unsupported versions and malformed pulses without mutating state or consuming a sequence", () => {
  const rejected: [string, Pulse, number][] = [
    ["version 0", heartbeat(1, { version: 0 }), 0],
    ["version 2", heartbeat(1, { version: 2 }), 0],
    ["undefined version", heartbeat(1, { version: undefined }), 0],
    ["zero epoch", heartbeat(1, { epoch: 0 }), 0],
    ["epoch over u32", heartbeat(1, { epoch: 0x1_0000_0000 }), 0],
    ["fractional epoch", heartbeat(1, { epoch: 1.5 }), 0],
    ["NaN epoch", heartbeat(1, { epoch: Number.NaN }), 0],
    ["zero sequence", heartbeat(0), 0],
    ["sequence over u32", heartbeat(0x1_0000_0000), 0],
    ["fractional sequence", heartbeat(1.5), 0],
    ["negative firstSeq", heartbeat(1, { firstSeq: -1 }), 0],
    ["firstSeq over u32", heartbeat(1, { firstSeq: 0x1_0000_0000 }), 0],
    ["fractional firstSeq", heartbeat(1, { firstSeq: 1.5 }), 0],
    ["unsupported mode", heartbeat(1, { mode: "background" }), 0],
    ["active without FPS", heartbeat(1, { appliedFps: null }), 0],
    ["active FPS 0", heartbeat(1, { appliedFps: 0 }), 0],
    ["active FPS 121", heartbeat(1, { appliedFps: 121 }), 0],
    ["fractional FPS", heartbeat(1, { appliedFps: 20.5 }), 0],
    ["idle without FPS", heartbeat(1, { mode: "idle", appliedFps: null }), 0],
    ["undefined FPS", heartbeat(1, { appliedFps: undefined }), 0],
    ["unknown with FPS", heartbeat(1, { mode: "unknown", appliedFps: 20 }), 0],
    ["unknown with zero FPS", heartbeat(1, { mode: "unknown", appliedFps: 0 }), 0],
    ["remaining 0", heartbeat(1, { remainingMs: 0 }), 0],
    ["remaining 5001", heartbeat(1, { remainingMs: 5_001 }), 0],
    ["fractional remaining", heartbeat(1, { remainingMs: 1.5 }), 0],
    ["negative age", heartbeat(1), -1],
    ["NaN age", heartbeat(1), Number.NaN],
    ["infinite age", heartbeat(1), Number.POSITIVE_INFINITY],
  ];
  for (const [label, bad, ageMs] of rejected) {
    const r = makeReceiver();
    const control = makeReceiver();
    r.begin(0, 1);
    control.begin(0, 1);
    const evidence = { ...bad, epoch: bad.epoch === 1 ? 99 : bad.epoch };
    r.pulse(100, 1, evidence, ageMs);
    assert.deepEqual(r.snapshot(100), control.snapshot(100), `${label}: malformed evidence must not mutate state`);
    r.pulse(150, 1, heartbeat(1), 0);
    control.pulse(150, 1, heartbeat(1), 0);
    assert.deepEqual(r.snapshot(160), control.snapshot(160), `${label}: malformed evidence must not consume sequence 1`);
  }
});

test("expires evidence after subtracting accumulated transport and delivery age", () => {
  const r = makeReceiver();
  r.begin(0, 1);
  r.pulse(1_000, 1, heartbeat(1, { remainingMs: 5_000 }), 1_200);
  assert.equal(r.snapshot(1_000).presentation.mode, "active");
  assert.equal(r.snapshot(4_799).presentation.mode, "active");
  assert.equal(r.snapshot(4_800).presentation.mode, "unknown");
  assert.equal(r.snapshot(4_800).presentation.ongoingMs, null);
  r.begin(5_000, 2);
  r.pulse(5_000, 2, heartbeat(1, { epoch: 2, remainingMs: 1 }), 0);
  assert.equal(r.snapshot(5_000).presentation.mode, "active");
  assert.equal(r.snapshot(5_001).presentation.mode, "unknown");
});

test("never activates evidence expired on receipt or replays it with a smaller age at the same sequence", () => {
  const r = makeReceiver();
  r.begin(0, 1);
  r.pulse(100, 1, heartbeat(1, { remainingMs: 100 }), 100);
  assert.equal(r.snapshot(100).presentation.mode, "unknown");
  r.pulse(110, 1, heartbeat(1, { remainingMs: 5_000 }), 0);
  assert.equal(r.snapshot(110).presentation.mode, "unknown");
  frame(r, 110, 1, "present-callback", 1);
  frame(r, 120, 1, "present-callback", 2);
  const afterReplay = r.snapshot(130);
  assert.equal(afterReplay.presentation.mode, "unknown");
  assert.equal(afterReplay.presentation.intervalSamples, 0);
  r.pulse(140, 1, heartbeat(2, { remainingMs: 250 }), 50);
  assert.equal(r.snapshot(140).presentation.mode, "active");
  assert.equal(r.snapshot(339).presentation.mode, "active");
  assert.equal(r.snapshot(340).presentation.mode, "unknown");
  r.begin(500, 2);
  r.pulse(500, 2, heartbeat(1, { epoch: 2, remainingMs: 1 }), 2);
  assert.equal(r.snapshot(500).presentation.mode, "unknown");
});

test("resets all observations on a new host epoch even at the same FPS", () => {
  const r = makeReceiver();
  r.begin(0, 1);
  r.pulse(0, 1, heartbeat(1, { epoch: 5, firstSeq: 1, appliedFps: 20 }), 0);
  frame(r, 0, 1, "present-callback", 1);
  frame(r, 0, 1, "receive", 1);
  frame(r, 10, 1, "receive", 2);
  frame(r, 20, 1, "present-callback", 2);
  const before = r.snapshot(30);
  assert.equal(before.presentation.intervalSamples, 1);
  assert.equal(before.presentation.p95Ms, 20);
  assert.equal(before.reception.intervalSamples, 1);
  assert.equal(before.reception.p95Ms, 10);
  r.pulse(40, 1, heartbeat(1, { epoch: 6, firstSeq: 1, appliedFps: 20 }), 0);
  const replaced = r.snapshot(40);
  assert.equal(replaced.generation, 1);
  assert.equal(replaced.presentation.mode, "active");
  assert.equal(replaced.presentation.intervalSamples, 0);
  assert.equal(replaced.presentation.p95Ms, null);
  assert.equal(replaced.presentation.freezeCount, null);
  assert.equal(replaced.reception.intervalSamples, 0);
  assert.equal(replaced.reception.p95Ms, null);
  frame(r, 50, 1, "present-callback", 1);
  frame(r, 70, 1, "present-callback", 2);
  const fresh = r.snapshot(80);
  assert.equal(fresh.presentation.intervalSamples, 1);
  assert.equal(fresh.presentation.p95Ms, 20);
  assert.equal(fresh.reception.intervalSamples, 0);
  r.pulse(90, 1, heartbeat(3, { epoch: 5, firstSeq: 1, appliedFps: 20 }), 0);
  const afterOldEpoch = r.snapshot(100);
  assert.equal(afterOldEpoch.presentation.mode, "active");
  assert.equal(afterOldEpoch.presentation.intervalSamples, 1);
  assert.equal(afterOldEpoch.presentation.p95Ms, 20);
  assert.equal(afterOldEpoch.reception.intervalSamples, 0);
});

test("rejects same-epoch boundary or FPS changes and admits them with a new host epoch", () => {
  const r = makeReceiver();
  r.begin(0, 1);
  r.pulse(0, 1, heartbeat(1, { epoch: 7, firstSeq: 100, appliedFps: 20 }), 0);
  frame(r, 0, 1, "present-callback", 100);
  frame(r, 20, 1, "present-callback", 101);
  const baseline = r.snapshot(30);
  assert.equal(baseline.presentation.thresholdMs, 150);
  assert.equal(baseline.presentation.intervalSamples, 1);
  assert.equal(baseline.presentation.p95Ms, 20);
  r.pulse(40, 1, heartbeat(2, { epoch: 7, firstSeq: 200, appliedFps: 20 }), 0);
  const boundaryRejected = r.snapshot(50);
  assert.equal(boundaryRejected.presentation.mode, "active");
  assert.equal(boundaryRejected.presentation.thresholdMs, 150);
  assert.equal(boundaryRejected.presentation.intervalSamples, 1);
  assert.equal(boundaryRejected.presentation.p95Ms, 20);
  r.pulse(60, 1, heartbeat(3, { epoch: 7, firstSeq: 100, appliedFps: 30 }), 0);
  const fpsRejected = r.snapshot(70);
  assert.equal(fpsRejected.presentation.mode, "active");
  assert.equal(fpsRejected.presentation.thresholdMs, 150);
  assert.equal(fpsRejected.presentation.intervalSamples, 1);
  assert.equal(fpsRejected.presentation.p95Ms, 20);
  frame(r, 80, 1, "present-callback", 102);
  const stillBoundary = r.snapshot(90);
  assert.equal(stillBoundary.presentation.intervalSamples, 2);
  assert.equal(stillBoundary.presentation.p95Ms, 60);
  r.pulse(100, 1, heartbeat(1, { epoch: 8, firstSeq: 200, appliedFps: 30 }), 0);
  const newEpoch = r.snapshot(100);
  assert.equal(newEpoch.presentation.mode, "active");
  assert.equal(newEpoch.presentation.thresholdMs, 100);
  assert.equal(newEpoch.presentation.intervalSamples, 0);
  assert.equal(newEpoch.presentation.p95Ms, null);
  frame(r, 100, 1, "present-callback", 200);
  frame(r, 110, 1, "present-callback", 201);
  const changed = r.snapshot(120);
  assert.equal(changed.presentation.thresholdMs, 100);
  assert.equal(changed.presentation.intervalSamples, 1);
  assert.equal(changed.presentation.p95Ms, 10);
});

test("handles u32 wire sequence wrap at zero without dropping earlier gaps", () => {
  const r = makeReceiver();
  r.begin(0, 1);
  r.pulse(0, 1, heartbeat(1, { firstSeq: 0xffff_fffe, appliedFps: 20 }), 0);
  frame(r, 90, 1, "present-callback", 0xffff_fffd);
  frame(r, 100, 1, "present-callback", 0xffff_fffe);
  frame(r, 110, 1, "present-callback", 0xffff_ffff);
  frame(r, 120, 1, "present-callback", 0);
  frame(r, 140, 1, "present-callback", 1);
  const snap = r.snapshot(150);
  assert.equal(snap.presentation.mode, "active");
  assert.equal(snap.presentation.intervalSamples, 3);
  assert.equal(snap.presentation.p95Ms, 20);
  assert.equal(snap.presentation.p99Ms, 20);
  assert.equal(snap.presentation.freezeCount, 0);
  assert.equal(snap.presentation.frozenMs, 0);
});

test("ignores exact half-range wire sequences before per-source tracking at zero and wrapped firstSeq boundaries", () => {
  const r = makeReceiver();
  r.begin(0, 1);
  r.pulse(0, 1, heartbeat(1, { firstSeq: 0, appliedFps: 20 }), 0);
  frame(r, 0, 1, "present-callback", 0x8000_0000);
  frame(r, 0, 1, "receive", 0x8000_0000);
  const ignored = r.snapshot(0);
  assert.equal(ignored.presentation.intervalSamples, 0);
  assert.equal(ignored.presentation.p95Ms, null);
  assert.equal(ignored.reception.intervalSamples, 0);
  assert.equal(ignored.reception.p95Ms, null);
  frame(r, 0, 1, "present-callback", 0);
  frame(r, 0, 1, "receive", 0);
  frame(r, 10, 1, "present-callback", 1);
  frame(r, 20, 1, "present-callback", 2);
  frame(r, 25, 1, "receive", 1);
  frame(r, 35, 1, "receive", 2);
  const valid = r.snapshot(40);
  assert.equal(valid.presentation.intervalSamples, 2);
  assert.equal(valid.presentation.p95Ms, 10);
  assert.equal(valid.reception.intervalSamples, 2);
  assert.equal(valid.reception.p95Ms, 25);

  const wrapped = makeReceiver();
  wrapped.begin(0, 1);
  wrapped.pulse(0, 1, heartbeat(1, { firstSeq: 0xffff_fffe, appliedFps: 20 }), 0);
  frame(wrapped, 0, 1, "present-callback", 0x7fff_fffe);
  frame(wrapped, 0, 1, "receive", 0x7fff_fffe);
  frame(wrapped, 0, 1, "present-callback", 0xffff_fffe);
  frame(wrapped, 0, 1, "receive", 0xffff_fffe);
  frame(wrapped, 15, 1, "present-callback", 0xffff_ffff);
  frame(wrapped, 30, 1, "present-callback", 0);
  frame(wrapped, 30, 1, "receive", 0xffff_ffff);
  frame(wrapped, 50, 1, "receive", 0);
  const afterWrap = wrapped.snapshot(60);
  assert.equal(afterWrap.presentation.intervalSamples, 2);
  assert.equal(afterWrap.presentation.p95Ms, 15);
  assert.equal(afterWrap.reception.intervalSamples, 2);
  assert.equal(afterWrap.reception.p95Ms, 30);
});

test("tracks frame sequence admission independently per source and only on primary stream 0", () => {
  const r = makeReceiver();
  r.begin(0, 1);
  r.pulse(0, 1, heartbeat(1), 0);
  frame(r, 0, 1, "present-callback", 1);
  frame(r, 0, 1, "receive", 1);
  frame(r, 500, 1, "present-callback", 2, 1);
  frame(r, 10, 1, "present-callback", 2);
  frame(r, 40, 1, "receive", 2);
  const snap = r.snapshot(50);
  assert.equal(snap.presentation.mode, "active");
  assert.equal(snap.presentation.intervalSamples, 1);
  assert.equal(snap.presentation.p95Ms, 10);
  assert.equal(snap.reception.mode, "active");
  assert.equal(snap.reception.intervalSamples, 1);
  assert.equal(snap.reception.p95Ms, 40);
});

test("rejects late, repeated, reordered, malformed, and stale frames without consuming valid sequences", () => {
  const r = makeReceiver();
  r.begin(0, 1);
  r.pulse(0, 1, heartbeat(1), 0);
  frame(r, 0, 1, "present-callback", 1);
  frame(r, 20, 1, "present-callback", 3);
  frame(r, 30, 1, "present-callback", 3);
  frame(r, 40, 1, "present-callback", 2);
  frame(r, 50, 1, "present-callback", 4.5);
  frame(r, 60, 1, "present-callback", 0x1_0000_0000);
  const first = r.snapshot(100);
  assert.equal(first.presentation.intervalSamples, 1);
  assert.equal(first.presentation.p95Ms, 20);
  frame(r, 110, 1, "present-callback", 2);
  frame(r, 120, 1, "present-callback", 4);
  const second = r.snapshot(130);
  assert.equal(second.presentation.intervalSamples, 2);
  assert.equal(second.presentation.p95Ms, 100);
  frame(r, 125, 1, "present-callback", 5);
  frame(r, 140, 1, "present-callback", 5);
  const third = r.snapshot(150);
  assert.equal(third.presentation.intervalSamples, 3);
  assert.equal(third.presentation.p95Ms, 100);
});

test("cuts continuity across background and does not reuse pulses observed while hidden", () => {
  const r = makeReceiver();
  r.begin(0, 1);
  r.pulse(0, 1, heartbeat(1), 0);
  frame(r, 0, 1, "present-callback", 1);
  frame(r, 10, 1, "present-callback", 2);
  assert.equal(r.snapshot(20).presentation.intervalSamples, 1);
  assert.equal(r.snapshot(20).presentation.p95Ms, 10);
  r.visibility(30, 1, "background");
  frame(r, 40, 1, "present-callback", 3);
  r.pulse(50, 1, heartbeat(2), 0);
  const hidden = r.snapshot(60);
  assert.equal(hidden.presentation.mode, "background");
  assert.equal(hidden.reception.mode, "background");
  assert.equal(hidden.presentation.intervalSamples, 1);
  r.visibility(100, 1, "visible");
  const resumed = r.snapshot(100);
  assert.equal(resumed.presentation.mode, "unknown");
  assert.equal(resumed.presentation.ongoingMs, null);
  assert.equal(resumed.presentation.intervalSamples, 1);
  r.pulse(110, 1, heartbeat(2), 0);
  assert.equal(r.snapshot(120).presentation.mode, "unknown");
  r.pulse(130, 1, heartbeat(3), 0);
  assert.equal(r.snapshot(140).presentation.mode, "active");
  frame(r, 150, 1, "present-callback", 5);
  frame(r, 165, 1, "present-callback", 6);
  const fresh = r.snapshot(175);
  assert.equal(fresh.presentation.intervalSamples, 2);
  assert.equal(fresh.presentation.p95Ms, 15);
  assert.equal(fresh.reception.intervalSamples, 0);
});

test("requires a new local epoch to reconnect and clears accumulated metrics for a new renderer", () => {
  const r = makeReceiver();
  r.begin(0, 1);
  r.pulse(0, 1, heartbeat(1), 0);
  frame(r, 0, 1, "present-callback", 1);
  frame(r, 20, 1, "present-callback", 2);
  assert.equal(r.snapshot(30).presentation.intervalSamples, 1);
  r.visibility(40, 1, "reconnecting");
  assert.equal(r.snapshot(50).presentation.mode, "reconnecting");
  r.visibility(60, 1, "visible");
  assert.equal(r.snapshot(70).presentation.mode, "reconnecting");
  r.pulse(80, 1, heartbeat(2), 0);
  frame(r, 90, 1, "present-callback", 3);
  const reconnecting = r.snapshot(100);
  assert.equal(reconnecting.presentation.mode, "reconnecting");
  assert.equal(reconnecting.reception.mode, "reconnecting");
  assert.equal(reconnecting.presentation.intervalSamples, 1);
  r.begin(200, 2);
  const replaced = r.snapshot(200);
  assert.equal(replaced.generation, 2);
  for (const stream of [replaced.presentation, replaced.reception]) {
    assertPristine(stream);
    assert.deepEqual(stream.excluded, { idle: 0, background: 0, reconnecting: 0, unknown: 0 });
  }
  r.visibility(300, 1, "background");
  r.pulse(300, 1, heartbeat(3), 0);
  frame(r, 300, 1, "present-callback", 4);
  const ignoredOld = r.snapshot(300);
  assert.equal(ignoredOld.generation, 2);
  assertPristine(ignoredOld.presentation);
  assertPristine(ignoredOld.reception);
  r.pulse(250, 2, heartbeat(1), 0);
  frame(r, 250, 2, "present-callback", 1);
  r.visibility(250, 2, "background");
  assert.deepEqual(r.snapshot(300), ignoredOld);
  r.pulse(400, 2, heartbeat(1), 0);
  const freshArmed = r.snapshot(405);
  assert.equal(freshArmed.presentation.mode, "active");
  assert.equal(freshArmed.presentation.intervalSamples, 0);
  frame(r, 410, 2, "present-callback", 1);
  frame(r, 430, 2, "present-callback", 2);
  const fresh = r.snapshot(440);
  assert.equal(fresh.presentation.intervalSamples, 1);
  assert.equal(fresh.presentation.p95Ms, 20);
  r.begin(450, 2);
  r.begin(450, 1);
  r.begin(450, 0);
  r.begin(450, 3.5);
  r.begin(450, Number.MAX_SAFE_INTEGER + 1);
  const retained = r.snapshot(460);
  assert.equal(retained.generation, 2);
  assert.equal(retained.presentation.mode, "active");
  assert.equal(retained.presentation.intervalSamples, 1);
  assert.equal(retained.presentation.p95Ms, 20);
});
