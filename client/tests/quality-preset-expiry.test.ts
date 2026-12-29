import assert from "node:assert/strict";
import { test } from "node:test";
import { createPresetMeasurements } from "../src/lib/quality-preset-feedback.ts";

const stats = { fps: 24, kbps: 850, fpsIntervalMs: 1000, rttMs: 25 };

function stream(samples: number[], lastRate: number) {
  const measurements = createPresetMeasurements(stats);
  samples.forEach((rttMs, second) => {
    measurements.observe(second * 1000, {
      ...stats, rttMs, rttSequence: second + 1, fpsSequence: Math.min(second, lastRate) + 1,
    }, true);
  });
  return measurements.read;
}

test("baseline expires before rate and RTT without another report", () => {
  const read = stream([25, 25, 25, ...Array(29).fill(105)], 30);
  assert.deepEqual(read(31999), { feedback: "congested", rttMs: 105, kbps: 850, nextExpiry: 32000 });
  assert.deepEqual(read(32000), { feedback: "unknown", rttMs: 105, kbps: 850, nextExpiry: 33500 });
  assert.deepEqual(read(33500), { feedback: "unknown", rttMs: 105, kbps: null, nextExpiry: 34500 });
  assert.deepEqual(read(34500), { feedback: "unavailable", rttMs: null, kbps: null, nextExpiry: Infinity });
});

test("rate expiry re-arms recovery expiry six seconds after recovery", () => {
  const read = stream([25, 25, 25, 105, 105, 105, ...Array(8).fill(25)], 10);
  assert.equal(read(13000).nextExpiry, 13500);
  assert.deepEqual(read(13500), { feedback: "recovered", rttMs: 25, kbps: null, nextExpiry: 14000 });
  assert.equal(read(13999).feedback, "recovered");
  assert.deepEqual(read(14000), { feedback: "unknown", rttMs: 25, kbps: null, nextExpiry: 16500 });
  assert.equal(read(16500).nextExpiry, Infinity);
});

test("baseline can end recovery early and simultaneous stale evidence stops the timer", () => {
  const read = stream([25, 25, 25, ...Array(26).fill(105), 25, 25, 25], 31);
  assert.equal(read(31000).feedback, "recovered");
  assert.equal(read(31000).nextExpiry, 32000);
  assert.equal(read(32000).feedback, "unknown");
  assert.equal(read(32000).nextExpiry, 34500);
  assert.equal(read(34500).nextExpiry, Infinity);
});
