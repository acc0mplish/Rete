import assert from "node:assert/strict";
import { test } from "node:test";
import {
  canCaptureFrameRateSample, captureFrameRateSample, observeFrameRates,
  type FrameRateObservation,
} from "../src/lib/frame-rate-summary.ts";

const scene = Array.from({ length: 240 }, (_, frame) => ({
  at: frame * (1000 / 120),
  x: frame % 80,
}));

const interval = (cap: number) => cap === 30 ? 1000 : 1200;

function sceneReport(cap: 30 | 60) {
  const received = scene.filter((_, frame) => frame % (120 / cap) === 0)
    .filter((_, frame) => frame % 20 !== 0);
  const presented = received.filter((_, frame) => frame % 12 !== 0);
  const rate = (frames: typeof scene, start: number, end: number) =>
    frames.filter(({ at }) => at >= start && at < end).length * 1000 / (end - start);
  return {
    requestedFps: cap,
    receivedFps: rate(received, 0, interval(cap)),
    presentedFps: rate(presented, 100, 1600),
    videoMode: "active",
  } as const;
}

const encoder = { codec: "h264", name: "secret-device", width: 1920, height: 1080 } as const;

function observation(cap: 30 | 60 = 30, fpsSequence = 1) {
  return {
    connection: 71234,
    surface: "secret-surface",
    target: cap,
    evidence: sceneReport(cap),
    stats: { direct: false, fpsSequence, fpsIntervalMs: interval(cap), rttSequence: 1, address: "192.0.2.44" },
    encoder,
  };
}

test("keeps two comparable snapshots of the same scene at different caps", () => {
  const first = captureFrameRateSample(observeFrameRates(null, observation()));
  const capChange = observeFrameRates(first, observation(60));
  assert.equal(canCaptureFrameRateSample(capChange.current), false);
  const mixed = observation(60, 2);
  const skipped = observeFrameRates(capChange, {
    ...mixed, stats: { ...mixed.stats, fpsIntervalMs: null },
    evidence: { ...mixed.evidence, receivedFps: null },
  });
  assert.equal(canCaptureFrameRateSample(skipped.current), false);
  const replay = observeFrameRates(skipped, mixed);
  assert.equal(replay.current.rates.received, null);
  const next = observation(60, 3);
  const updated = observeFrameRates(replay, next);
  // Presentation has no report identity. An unchanged value across a cap change is ambiguous.
  assert.equal(updated.current.rates.presented, null);
  const presentationCleared = observeFrameRates(updated, {
    ...next, evidence: { ...sceneReport(60), presentedFps: null },
  });
  const second = captureFrameRateSample(observeFrameRates(presentationCleared, next));
  assert.deepEqual(second.saved.map(({ rates }) => [rates.target, rates.received, rates.presented]), [
    [30, 28, 26.7], [60, 56.7, 52.7],
  ]);
  assert.deepEqual(second.saved.map((sample) => sample.intervalMs), [1000, 1200]);
  assert.equal(second.saved[0].route, "relay");
  assert.deepEqual(second.saved[0].resolution, { width: 1920, height: 1080 });
  const serialized = JSON.stringify(second.saved);
  for (const hidden of ["secret-device", "secret-surface", "192.0.2.44", "71234", "position", "address"]) {
    assert.equal(serialized.includes(hidden), false);
  }
  assert.deepEqual(captureFrameRateSample(second).saved, [second.current, second.current]);
});

test("a cleared Metal interval allows equal FPS before the next receipt", () => {
  const input = observation();
  const first = observeFrameRates(null, input);
  const next = observation(60, 2);
  const boundary = {
    ...next, stats: { ...next.stats, fpsIntervalMs: null },
    evidence: { ...next.evidence, receivedFps: null, presentedFps: null },
  };
  const mixed = observeFrameRates(observeFrameRates(first, boundary), boundary);
  assert.equal(canCaptureFrameRateSample(mixed.current), false);
  const clean = observeFrameRates(mixed, {
    ...boundary, evidence: { ...boundary.evidence, presentedFps: input.evidence.presentedFps },
  });
  assert.equal(clean.current.rates.presented, first.current.rates.presented);
  assert.equal(clean.current.rates.received, null);
  assert.equal(clean.current.intervalMs, null);
});

test("discards saved samples and stale values across connections and surfaces", () => {
  const input = observation();
  const first = captureFrameRateSample(observeFrameRates(null, input));
  for (const patch of [{ connection: null }, { connection: 2 }, { surface: "other-display" }]) {
    const next = observeFrameRates(first, { ...input, ...patch });
    assert.deepEqual(next.saved, []);
    assert.equal(next.current.rates.received, null);
    assert.equal(next.current.rates.presented, null);
    assert.equal(next.current.codec, null);
    assert.equal(next.current.resolution, null);
    assert.equal(next.current.route, null);
    assert.equal(captureFrameRateSample(next), next);
  }
  const switched = observeFrameRates(first, { ...input, surface: "other-display" });
  const mixed = observeFrameRates(switched, {
    ...input, surface: "other-display", stats: { ...input.stats, fpsSequence: 2, fpsIntervalMs: null },
  });
  assert.equal(mixed.current.rates.received, null);
  const fresh = observeFrameRates(mixed, {
    ...input, surface: "other-display", stats: { ...input.stats, direct: true, fpsSequence: 3 },
    encoder: { ...encoder, width: 1280, height: 720 },
    evidence: { ...input.evidence, presentedFps: 25 },
  });
  assert.equal(fresh.current.route, "direct");
  assert.deepEqual(fresh.current.resolution, { width: 1280, height: 720 });
  assert.equal(fresh.current.rates.received, 28);
  assert.equal(fresh.current.rates.presented, 25);
  assert.deepEqual(fresh.saved, []);
  const old = observation(30, 99);
  const reconnect = observeFrameRates(observeFrameRates(null, old), { ...old, connection: 2 });
  assert.equal(observeFrameRates(reconnect, { ...old, connection: 2 }).current.intervalMs, null);
  const restarted = observeFrameRates(reconnect, { ...observation(), connection: 2 });
  assert.equal(restarted.current.intervalMs, 1000);
});

test("separates reported zero, pending, paused, and unavailable presentation", () => {
  const input = observation();
  const zeroEvidence = { ...input.evidence, receivedFps: 0, presentedFps: 0 };
  const zero = observeFrameRates(null, { ...input, evidence: zeroEvidence });
  assert.equal(zero.current.rates.received, 0);
  assert.equal(zero.current.rates.presented, 0);
  assert.equal(canCaptureFrameRateSample(zero.current), true);
  const pending = observeFrameRates(null, {
    ...input, stats: { direct: null }, encoder: null,
    evidence: { ...zeroEvidence, receivedFps: null, presentedFps: null },
  });
  assert.equal(pending.current.route, null);
  assert.equal(canCaptureFrameRateSample(pending.current), false);
  const background = observeFrameRates(null, { ...input, evidence: { ...zeroEvidence, videoMode: "background" } });
  assert.equal(background.current.rates.received, 0);
  assert.equal(background.current.rates.presented, null);
  const paused = observeFrameRates(zero, { ...input, evidence: { ...zeroEvidence, videoMode: "paused" } });
  assert.equal(paused.current.codec, null);
  assert.equal(paused.current.rates.received, null);
  assert.equal(paused.current.rates.presented, null);
  assert.equal(canCaptureFrameRateSample(paused.current), false);
});

test("route and Pong events cannot replay an interval or unblock a cap change", () => {
  const input = observation(30, 4);
  const first = observeFrameRates(null, input);
  assert.equal(observeFrameRates(first, { ...input }).current.intervalMs, 1000);
  const route = { ...input.stats, direct: true, rttSequence: 2 };
  const replay = observeFrameRates(first, { ...input, stats: route });
  assert.equal(replay.current.route, "direct");
  assert.equal(replay.current.rates.received, null);
  assert.equal(replay.current.intervalMs, null);
  const changed = observeFrameRates(first, { ...input, target: 60 });
  let state = changed;
  for (const fpsSequence of [4, 3, 4]) {
    state = observeFrameRates(state, { ...input, target: 60, stats: { ...route, fpsSequence } });
    assert.equal(state.current.rates.received, null);
    assert.equal(canCaptureFrameRateSample(state.current), false);
  }
  state = observeFrameRates(state, { ...input, target: 60, stats: { ...route, fpsSequence: 5, fpsIntervalMs: null } });
  assert.equal(state.current.rates.received, null);
  const fresh = observeFrameRates(state, { ...input, target: 60, stats: { ...route, fpsSequence: 6 } });
  assert.equal(fresh.current.rates.received, 28);
  assert.equal(fresh.current.intervalMs, 1000);
});

test("missing or malformed interval evidence never establishes a received rate", () => {
  const input = observation();
  const reports: FrameRateObservation["stats"][] = [
    { direct: false },
    { direct: false, fpsSequence: 0, fpsIntervalMs: null },
    ...[0, -1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1].map((fpsSequence) => ({ ...input.stats, fpsSequence })),
    ...[null, undefined, 0, -1, NaN, Infinity].map((fpsIntervalMs) => ({ ...input.stats, fpsIntervalMs })),
  ];
  for (const stats of reports) {
    const { current } = observeFrameRates(null, { ...input, stats });
    assert.equal(current.rates.received, null);
    assert.equal(current.intervalMs, null);
    assert.equal(current.rates.presented, 26.7);
  }
});
