import assert from "node:assert/strict";
import { test } from "node:test";
import { createPresetFeedback, createPresetMeasurements, FEEDBACK_STALE_MS } from "../src/lib/quality-preset-feedback.ts";

const stats = { rttMs: 25, fps: 24, kbps: 850, fpsIntervalMs: 1000 };

test("one elevated Pong cannot become congestion or renew itself through frozen stats", () => {
  const measurements = createPresetMeasurements(stats);
  function report(second: number, rttSequence: number, rttMs: number) {
    const now = second * 1000;
    measurements.observe(now, { ...stats, rttSequence, rttMs, fpsSequence: second }, true);
    return measurements.read(now);
  }
  for (const second of [1, 2, 3]) report(second, second, 25);
  for (const second of [4, 5, 6, 7]) {
    const sample = report(second, 4, 100);
    assert.equal(sample.feedback, "unknown");
    assert.equal(sample.nextExpiry, 4000 + FEEDBACK_STALE_MS);
  }
  assert.equal(measurements.read(4000 + FEEDBACK_STALE_MS).feedback, "unavailable");
  for (const second of [8, 9]) {
    const sample = report(second, 4, 100);
    assert.equal(sample.feedback, "unavailable");
    assert.equal(sample.rttMs, null);
    assert.equal(sample.kbps, 850);
  }
  for (const second of [10, 11, 12]) report(second, second, 25);
  for (const second of [13, 14, 15]) report(second, second, 100);
  assert.equal(measurements.read(15000).feedback, "congested");
  for (const second of [16, 17, 18]) report(second, second, 25);
  assert.equal(measurements.read(18000).feedback, "recovered");
});

test("invalid, cached, paused and pre-route counters cannot supply fresh measurements", () => {
  const cached = { ...stats, rttSequence: 5, fpsSequence: 5 };
  const measurements = createPresetMeasurements(cached);
  for (const sequence of [5, 4, 0, -1, 5.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1, undefined]) {
    measurements.observe(0, { ...stats, rttSequence: sequence, fpsSequence: sequence }, true);
    assert.equal(measurements.read(0).feedback, "unavailable");
    assert.equal(measurements.read(0).kbps, null);
  }
  const paused = { ...stats, rttSequence: 6, fpsSequence: 6 };
  measurements.observe(1000, paused, false);
  measurements.observe(2000, paused, true);
  assert.equal(measurements.read(2000).rttMs, null);
  assert.equal(measurements.read(2000).kbps, null);
  const active = { ...stats, rttSequence: 7, fpsSequence: 7 };
  measurements.observe(3000, active, true);
  assert.equal(measurements.read(3000).rttMs, 25);
  assert.equal(measurements.read(3000).kbps, 850);
  measurements.observe(7000, { ...active, rttSequence: 8 }, true);
  assert.equal(measurements.read(7000).kbps, null);
  measurements.reset();
  measurements.observe(8000, { ...active, rttSequence: 8 }, true);
  assert.equal(measurements.read(8000).rttMs, null);
  assert.equal(measurements.read(8000).kbps, null);
});

test("fresh Pong samples remain valid when the frame interval is repeated or rejected", () => {
  const measurements = createPresetMeasurements(stats);
  measurements.observe(1000, { ...stats, fpsSequence: 1, rttSequence: 1 }, true);
  measurements.observe(2000, {
    ...stats, fpsSequence: 1, fpsIntervalMs: null, rttSequence: 2, rttMs: 26,
  }, true);
  assert.equal(measurements.read(2000).kbps, 850);
  measurements.observe(3000, {
    ...stats, fpsSequence: 2, fpsIntervalMs: null, rttSequence: 3, rttMs: 24,
  }, true);
  assert.equal(measurements.read(3000).kbps, null);
  assert.equal(measurements.read(3000).rttMs, 24);
  assert.equal(measurements.read(3000).feedback, "unknown");
});

test("repeated frame counters leave the measured bitrate and its deadline intact", () => {
  const measurements = createPresetMeasurements(stats);
  measurements.observe(1000, { ...stats, fpsSequence: 1, rttSequence: 1 }, true);
  const deadline = 1000 + FEEDBACK_STALE_MS;
  const repeated = { ...stats, fpsSequence: 1, fpsIntervalMs: null, fps: NaN, kbps: 900 };
  measurements.observe(2000, { ...repeated, rttSequence: 1 }, true);
  measurements.observe(3000, { ...repeated, rttSequence: 2 }, true);
  assert.equal(measurements.read(3000).nextExpiry, deadline);
  assert.equal(measurements.read(deadline - 1).kbps, 850);
  assert.equal(measurements.read(deadline).kbps, null);
  measurements.observe(deadline + 1, { ...stats, fpsSequence: 1, rttSequence: 3 }, true);
  assert.equal(measurements.read(deadline + 1).kbps, null);
});

test("new invalid frame intervals clear bitrate and cannot be replayed as valid", () => {
  for (const rejected of [
    { fpsSequence: 3 }, { fpsIntervalMs: null }, { fps: NaN }, { fps: -1 },
    { kbps: Infinity }, { kbps: -1 },
  ]) {
    const measurements = createPresetMeasurements(stats);
    measurements.observe(1000, { ...stats, fpsSequence: 1 }, true);
    assert.equal(measurements.read(1000).kbps, 850);
    const next = { ...stats, fpsSequence: rejected.fpsSequence ?? 2 };
    measurements.observe(2000, { ...next, ...rejected }, true);
    assert.equal(measurements.read(2000).kbps, null);
    measurements.observe(2500, next, true);
    assert.equal(measurements.read(2500).kbps, null);
    measurements.observe(3000, { ...next, fpsSequence: next.fpsSequence + 1, kbps: 0 }, true);
    assert.equal(measurements.read(3000).kbps, 0);
  }
});

test("reports sustained latency rises and recoveries across repeated cycles", () => {
  const feedback = createPresetFeedback();
  let time = 0;
  const samples = (...rtts: number[]) => rtts.map((rtt) => feedback.report(time += 1000, rtt));

  assert.deepEqual(samples(24, 26, 25), ["unknown", "unknown", "unknown"]);
  for (let cycle = 0; cycle < 3; cycle++) {
    assert.deepEqual(samples(100, 102, 110), ["unknown", "unknown", "congested"]);
    assert.deepEqual(samples(25, 110, 25, 26, 25),
      ["congested", "congested", "congested", "congested", "recovered"]);
  }
  assert.deepEqual(samples(24, 25, 26, 25, 24, 25),
    ["recovered", "recovered", "recovered", "recovered", "recovered", "unknown"]);
});

test("bursts and transient rises cannot replace consecutive spaced reports", () => {
  const feedback = createPresetFeedback();
  for (const time of [0, 1000, 2000]) feedback.report(time, 75);
  for (const time of [3000, 3005, 3010]) {
    assert.equal(feedback.report(time, 130), "unknown");
  }
  assert.equal(feedback.report(4000, 75), "unknown");
  assert.equal(feedback.report(5000, 130), "unknown");
  assert.equal(feedback.report(6000, 130), "unknown");
  assert.equal(feedback.report(7000, 130), "congested");
});

test("stale, missing and reset evidence cannot imply recovery or reuse a prior baseline", () => {
  for (const invalidate of ["stale", "missing", "invalid", "reset"] as const) {
    const feedback = createPresetFeedback();
    for (const time of [0, 1000, 2000]) feedback.report(time, 25);
    for (const time of [3000, 4000, 5000]) feedback.report(time, 110);
    assert.equal(feedback.read(5000), "congested");

    let now = 6000;
    if (invalidate === "stale") now = 5000 + FEEDBACK_STALE_MS;
    if (invalidate === "missing") feedback.report(now, null);
    if (invalidate === "invalid") feedback.report(now, Infinity);
    if (invalidate === "reset") feedback.reset();
    assert.equal(feedback.read(now), "unavailable");
    for (const time of [now + 1000, now + 2000, now + 3000]) {
      assert.equal(feedback.report(time, 26), "unknown");
    }
  }
});

test("ongoing reports do not keep an old reference indefinitely", () => {
  const feedback = createPresetFeedback();
  for (const time of [0, 1000, 2000]) feedback.report(time, 25);
  for (let time = 3000; time < 32000; time += 1000) feedback.report(time, 105);
  assert.equal(feedback.read(31000), "congested");
  assert.equal(feedback.report(32000, 105), "unknown");
  assert.equal(feedback.report(33000, 25), "unknown");
  assert.equal(feedback.report(34000, 25), "unknown");
});
