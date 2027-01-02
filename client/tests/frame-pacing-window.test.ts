import { test } from "node:test";
import assert from "node:assert/strict";
import * as pacing from "../src/lib/frame-pacing.ts";

type Source = "present-callback" | "receive";
type State = "visible" | "background" | "reconnecting";
type Evidence = { sequence: number; mode: "active" | "idle" | "unknown"; appliedFps: number | null; validForMs: number };
type Snap = { generation: number | null; presentation: pacing.FramePacingSnapshot; reception: pacing.FramePacingSnapshot };
type WindowApi = {
  begin(atMs: number, generation: number): void;
  visibility(atMs: number, generation: number, state: State): void;
  activity(atMs: number, generation: number, evidence: Evidence): void;
  frame(atMs: number, generation: number, source: Source, stream: number, frameSequence: number): void;
  snapshot(atMs: number): Snap;
};
type WindowCtor = new () => WindowApi;

function makeWindow(): WindowApi {
  const ctor = (pacing as unknown as Record<string, unknown>)["FramePacingWindow"];
  assert.equal(typeof ctor, "function", "FramePacingWindow must be exported");
  return new (ctor as WindowCtor)();
}

function active(sequence: number, appliedFps: number | null = 20, validForMs = 5_000): Evidence {
  return { sequence, mode: "active", appliedFps, validForMs };
}

function frame(win: WindowApi, atMs: number, generation: number, source: Source, frameSequence: number, stream = 0): void {
  win.frame(atMs, generation, source, stream, frameSequence);
}

function core(s: pacing.FramePacingSnapshot): unknown[] {
  return [s.mode, s.thresholdMs, s.intervalSamples, s.p95Ms, s.freezeCount, s.frozenMs];
}

test("ignores stale generations and high stale timestamps", () => {
  const win = makeWindow();
  win.begin(1_000, 1);
  win.activity(1_000, 1, active(1));
  frame(win, 1_000, 1, "present-callback", 1);
  frame(win, 1_020, 1, "present-callback", 2);
  win.begin(2_000, 2);
  win.activity(2_000, 2, active(1));
  frame(win, 2_000, 2, "present-callback", 1);
  frame(win, 2_020, 2, "present-callback", 2);
  win.begin(100_000, 1);
  win.visibility(100_000, 1, "reconnecting");
  win.activity(100_000, 1, active(2));
  frame(win, 100_000, 1, "present-callback", 3);
  win.begin(100_000, 2);
  win.visibility(2_100, 2, "background");
  const snap = win.snapshot(2_200);
  assert.equal(snap.generation, 2);
  assert.deepEqual(core(snap.presentation), ["background", null, 1, 20, 0, 0]);
});

test("ignores stale timestamps and lets valid snapshots advance time", () => {
  const win = makeWindow();
  win.begin(0, 1);
  assert.equal(win.snapshot(5_000).generation, 1);
  win.activity(4_000, 1, active(1));
  assert.equal(win.snapshot(5_010).presentation.mode, "unknown");
  win.activity(5_010, 1, active(2));
  assert.equal(win.snapshot(5_020).presentation.mode, "active");
  win.visibility(6_000, 1, "background");
  win.visibility(5_900, 1, "visible");
  assert.equal(win.snapshot(6_100).presentation.mode, "background");
});

test("stops an expired evidence tail at the deadline and recovers in a new segment", () => {
  const win = makeWindow();
  win.begin(0, 1);
  win.activity(0, 1, active(1, 20, 1_000));
  frame(win, 0, 1, "present-callback", 1);
  const expired = win.snapshot(5_000);
  assert.deepEqual(core(expired.presentation), ["unknown", null, 0, null, 1, 850]);
  assert.equal(expired.presentation.ongoingMs, null);
  assert.deepEqual(core(expired.reception), ["unknown", null, 0, null, null, null]);
  const later = win.snapshot(10_000);
  assert.deepEqual(core(later.presentation), ["unknown", null, 0, null, 1, 850]);
  win.activity(10_000, 1, active(2));
  frame(win, 10_000, 1, "present-callback", 2);
  frame(win, 10_020, 1, "present-callback", 3);
  assert.deepEqual(core(win.snapshot(10_030).presentation), ["active", 150, 1, 20, 1, 850]);
});

test("does not bridge gaps when activity repeats at the expiry deadline", () => {
  const win = makeWindow();
  win.begin(0, 1);
  win.activity(0, 1, active(1, 20, 1_000));
  frame(win, 0, 1, "present-callback", 1);
  win.activity(1_000, 1, active(2));
  frame(win, 1_000, 1, "present-callback", 2);
  assert.deepEqual(core(win.snapshot(1_050).presentation), ["active", 150, 0, null, 1, 850]);
  frame(win, 1_050, 1, "present-callback", 3);
  assert.deepEqual(core(win.snapshot(1_100).presentation), ["active", 150, 1, 50, 1, 850]);
});

test("accepts exactly 5000 ms validity and expires at its exclusive deadline", () => {
  const win = makeWindow();
  win.begin(0, 1);
  win.activity(0, 1, active(1, 20, 5_000));
  assert.equal(win.snapshot(4_999).presentation.mode, "active");
  assert.equal(win.snapshot(5_000).presentation.mode, "unknown");
});

test("requires strictly increasing activity sequences per generation", () => {
  const win = makeWindow();
  win.begin(0, 1);
  win.activity(0, 1, active(1));
  win.activity(10, 1, { sequence: 1, mode: "idle", appliedFps: null, validForMs: 5_000 });
  assert.equal(win.snapshot(20).presentation.mode, "active");
  win.activity(30, 1, { sequence: 3, mode: "idle", appliedFps: null, validForMs: 5_000 });
  assert.equal(win.snapshot(40).presentation.mode, "idle");
  win.activity(50, 1, active(2));
  assert.equal(win.snapshot(60).presentation.mode, "idle");
  win.activity(70, 1, active(4));
  assert.equal(win.snapshot(80).presentation.mode, "active");
});

test("ignores duplicate, reordered, and redraw frame sequences", () => {
  const win = makeWindow();
  win.begin(0, 1);
  win.activity(0, 1, active(1));
  frame(win, 0, 1, "present-callback", 1);
  frame(win, 20, 1, "present-callback", 3);
  frame(win, 40, 1, "present-callback", 2);
  frame(win, 200, 1, "present-callback", 3);
  assert.deepEqual(core(win.snapshot(100).presentation), ["active", 150, 1, 20, 0, 0]);
});

test("admits only primary stream 0 frames", () => {
  const win = makeWindow();
  win.begin(0, 1);
  win.activity(0, 1, active(1));
  frame(win, 0, 1, "present-callback", 1);
  frame(win, 20, 1, "present-callback", 2);
  frame(win, 500, 1, "present-callback", 3, 1);
  const snap = win.snapshot(100);
  assert.deepEqual(core(snap.presentation), ["active", 150, 1, 20, 0, 0]);
  assert.deepEqual(core(snap.reception), ["active", 150, 0, null, null, null]);
});

test("cuts continuity across background and re-arms only on fresh visible evidence", () => {
  const win = makeWindow();
  win.begin(0, 1);
  win.activity(0, 1, active(1));
  frame(win, 0, 1, "present-callback", 1);
  frame(win, 20, 1, "present-callback", 2);
  win.visibility(30, 1, "background");
  assert.deepEqual(core(win.snapshot(40).presentation), ["background", null, 1, 20, 0, 0]);
  win.activity(50, 1, active(2));
  frame(win, 500, 1, "present-callback", 3);
  assert.deepEqual(core(win.snapshot(600).presentation), ["background", null, 1, 20, 0, 0]);
  win.visibility(1_000, 1, "visible");
  const unknown = win.snapshot(1_100).presentation;
  assert.deepEqual(core(unknown), ["unknown", null, 1, 20, 0, 0]);
  assert.equal(unknown.ongoingMs, null);
  frame(win, 1_200, 1, "present-callback", 4);
  assert.deepEqual(core(win.snapshot(1_250).presentation), ["unknown", null, 1, 20, 0, 0]);
  win.activity(1_300, 1, active(3));
  frame(win, 1_300, 1, "present-callback", 10);
  frame(win, 1_320, 1, "present-callback", 11);
  assert.deepEqual(core(win.snapshot(1_400).presentation), ["active", 150, 2, 20, 0, 0]);
});

test("reconnect and new generation reset metrics without carrying the same FPS", () => {
  const win = makeWindow();
  win.begin(0, 1);
  win.activity(0, 1, active(1, 20, 5_000));
  frame(win, 0, 1, "present-callback", 1);
  frame(win, 500, 1, "present-callback", 2);
  assert.deepEqual(core(win.snapshot(510).presentation), ["active", 150, 1, 500, 1, 350]);
  win.visibility(600, 1, "reconnecting");
  const reconnecting = win.snapshot(610);
  assert.equal(reconnecting.presentation.mode, "reconnecting");
  assert.equal(reconnecting.reception.mode, "reconnecting");
  assert.ok(reconnecting.presentation.excluded.reconnecting > 0);
  win.begin(1_000, 2);
  const reset = win.snapshot(1_000);
  assert.equal(reset.generation, 2);
  for (const stream of [reset.presentation, reset.reception]) {
    assert.deepEqual(core(stream), ["unknown", null, 0, null, null, null]);
    assert.equal(stream.ongoingMs, null);
    assert.equal(stream.lastRecoveredGapMs, null);
    assert.deepEqual(stream.excluded, { idle: 0, background: 0, reconnecting: 0, unknown: 0 });
  }
  win.activity(1_000, 2, active(1, 20, 5_000));
  frame(win, 1_000, 2, "present-callback", 1);
  frame(win, 1_020, 2, "present-callback", 2);
  const resumed = win.snapshot(1_100);
  assert.equal(resumed.generation, 2);
  assert.deepEqual(core(resumed.presentation), ["active", 150, 1, 20, 0, 0]);
});

test("keeps presentation and reception metrics independent without false zeros", () => {
  const win = makeWindow();
  const idle = win.snapshot(0);
  assert.equal(idle.generation, null);
  assert.equal(idle.presentation.source, "present-callback");
  assert.equal(idle.reception.source, "receive");
  for (const stream of [idle.presentation, idle.reception]) {
    assert.deepEqual(core(stream), ["unknown", null, 0, null, null, null]);
    assert.equal(stream.p99Ms, null);
    assert.equal(stream.ongoingMs, null);
  }
  win.begin(0, 1);
  win.activity(0, 1, active(1, 20, 5_000));
  frame(win, 0, 1, "present-callback", 1);
  frame(win, 0, 1, "receive", 1);
  frame(win, 10, 1, "present-callback", 2);
  for (let sequence = 2; sequence <= 5; sequence += 1) {
    frame(win, (sequence - 1) * 100, 1, "receive", sequence);
  }
  const snap = win.snapshot(410);
  assert.equal(snap.presentation.mode, "active");
  assert.equal(snap.reception.mode, "active");
  assert.deepEqual(core(snap.presentation), ["active", 150, 1, 10, 1, 250]);
  assert.equal(snap.presentation.ongoingMs, 250);
  assert.deepEqual(core(snap.reception), ["active", 150, 4, 100, 0, 0]);
  assert.equal(snap.reception.p99Ms, 100);
  assert.equal(snap.reception.ongoingMs, 0);
  assert.equal(snap.reception.lastRecoveredGapMs, null);
});

test("does not infer an applied FPS from missing or invalid evidence", () => {
  const win = makeWindow();
  win.begin(0, 1);
  win.activity(0, 1, active(1, null));
  frame(win, 0, 1, "present-callback", 1);
  frame(win, 16, 1, "present-callback", 2);
  frame(win, 33, 1, "present-callback", 3);
  const missing = win.snapshot(1_000);
  assert.deepEqual(core(missing.presentation), ["unknown", null, 0, null, null, null]);
  assert.deepEqual(core(missing.reception), ["unknown", null, 0, null, null, null]);
  for (const [index, fps] of [0, 60.5, 241].entries()) {
    const atMs = 2_000 + index * 100;
    const generation = 2 + index;
    win.begin(atMs, generation);
    win.activity(atMs, generation, active(1, fps));
    frame(win, atMs, generation, "present-callback", 1);
    frame(win, atMs + 20, generation, "present-callback", 2);
    assert.deepEqual(core(win.snapshot(atMs + 30).presentation), ["unknown", null, 0, null, null, null]);
  }
  win.begin(3_000, 5);
  win.activity(3_000, 5, active(1, 240));
  assert.deepEqual(core(win.snapshot(3_010).presentation), ["active", 100, 0, null, null, null]);
});

test("rejects 5001 ms validity and expires 5000 ms evidence at its exact deadline", () => {
  const win = makeWindow();
  win.begin(0, 1);
  win.activity(0, 1, active(1, 20, 5_001));
  assert.equal(win.snapshot(10).presentation.mode, "unknown");
  win.activity(20, 1, active(2, 20, 5_000));
  assert.equal(win.snapshot(20).presentation.mode, "active");
  assert.equal(win.snapshot(5_019).presentation.mode, "active");
  assert.equal(win.snapshot(5_020).presentation.mode, "unknown");
});

test("does not count stale receive frames or consume receive sequences after a newer present frame", () => {
  const run = (withInvalidSnapshot: boolean): Snap => {
    const win = makeWindow();
    win.begin(0, 1);
    win.activity(0, 1, active(1, 20, 5_000));
    frame(win, 500, 1, "present-callback", 1);
    if (withInvalidSnapshot) {
      win.snapshot(Number.NaN);
    }
    frame(win, 100, 1, "receive", 1);
    frame(win, 200, 1, "receive", 2);
    const stale = win.snapshot(500);
    assert.equal(stale.presentation.mode, "active");
    assert.equal(stale.presentation.intervalSamples, 0);
    assert.deepEqual(core(stale.reception), ["active", 150, 0, null, null, null]);
    assert.equal(stale.reception.ongoingMs, null);
    frame(win, 500, 1, "receive", 1);
    if (withInvalidSnapshot) {
      win.snapshot(Number.NaN);
    }
    frame(win, 600, 1, "receive", 2);
    return win.snapshot(610);
  };
  const baseline = run(false);
  assert.equal(baseline.presentation.mode, "active");
  assert.equal(baseline.presentation.intervalSamples, 0);
  assert.equal(baseline.reception.mode, "active");
  assert.deepEqual(core(baseline.reception), ["active", 150, 1, 100, 0, 0]);
  assert.equal(baseline.reception.p95Ms, 100);
  assert.equal(baseline.reception.ongoingMs, 0);
  const withInvalid = run(true);
  assert.deepEqual(withInvalid, baseline);
});

type HeartbeatMode = "idle" | "unknown";
type MalformedHeartbeatCase = {
  label: string;
  sequence: unknown;
  includeAppliedFps: boolean;
  appliedFps: unknown;
};

function heartbeatEvidence(
  mode: HeartbeatMode,
  sequence: unknown,
  appliedFps: unknown,
  includeAppliedFps = true,
): Evidence {
  const evidence: Record<string, unknown> = { sequence, mode, validForMs: 5_000 };
  if (includeAppliedFps) {
    evidence.appliedFps = appliedFps;
  }
  return evidence as unknown as Evidence;
}

const malformedHeartbeatCases: MalformedHeartbeatCase[] = [
  { label: "missing appliedFps", sequence: 2, includeAppliedFps: false, appliedFps: null },
  { label: "undefined appliedFps", sequence: 2, includeAppliedFps: true, appliedFps: undefined },
  { label: "wrong-type string appliedFps", sequence: 2, includeAppliedFps: true, appliedFps: "20" },
  { label: "wrong-type boolean appliedFps", sequence: 2, includeAppliedFps: true, appliedFps: true },
  { label: "negative appliedFps", sequence: 2, includeAppliedFps: true, appliedFps: -1 },
  { label: "NaN appliedFps", sequence: 2, includeAppliedFps: true, appliedFps: Number.NaN },
  { label: "infinite appliedFps", sequence: 2, includeAppliedFps: true, appliedFps: Number.POSITIVE_INFINITY },
  { label: "negative infinite appliedFps", sequence: 2, includeAppliedFps: true, appliedFps: Number.NEGATIVE_INFINITY },
  { label: "duplicate sequence", sequence: 1, includeAppliedFps: true, appliedFps: null },
  { label: "zero sequence", sequence: 0, includeAppliedFps: true, appliedFps: null },
  { label: "negative sequence", sequence: -1, includeAppliedFps: true, appliedFps: null },
  { label: "NaN sequence", sequence: Number.NaN, includeAppliedFps: true, appliedFps: null },
];

function assertMalformedHeartbeats(mode: HeartbeatMode): void {
  for (const malformed of malformedHeartbeatCases) {
    const win = makeWindow();
    const control = makeWindow();
    for (const instance of [win, control]) {
      instance.begin(0, 1);
      instance.activity(0, 1, active(1, 20, 5_000));
      frame(instance, 0, 1, "present-callback", 1);
      frame(instance, 20, 1, "present-callback", 2);
    }
    win.activity(
      500,
      1,
      heartbeatEvidence(mode, malformed.sequence, malformed.appliedFps, malformed.includeAppliedFps),
    );
    const afterMalformed = win.snapshot(40);
    const controlBefore = control.snapshot(40);
    assert.deepEqual(
      afterMalformed,
      controlBefore,
      `${mode} ${malformed.label}: malformed heartbeat must not mutate state or clock`,
    );
    win.activity(45, 1, heartbeatEvidence(mode, 2, null));
    control.activity(45, 1, heartbeatEvidence(mode, 2, null));
    const afterValid = win.snapshot(60);
    const controlAfter = control.snapshot(60);
    assert.equal(
      controlAfter.presentation.mode,
      mode,
      `${mode}: valid heartbeat with explicit null must apply`,
    );
    assert.equal(
      afterValid.presentation.mode,
      mode,
      `${mode} ${malformed.label}: valid heartbeat must still apply without sequence consumption`,
    );
    assert.deepEqual(
      afterValid,
      controlAfter,
      `${mode} ${malformed.label}: malformed heartbeat changed later state`,
    );
  }
}

test("malformed idle heartbeats do not mutate state or consume a sequence", () => {
  assertMalformedHeartbeats("idle");
});

test("malformed unknown heartbeats do not mutate state or consume a sequence", () => {
  assertMalformedHeartbeats("unknown");
});
