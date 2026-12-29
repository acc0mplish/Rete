import assert from "node:assert/strict";
import { test } from "node:test";
import { frameRates } from "../src/lib/frame-rates.ts";

const evidence = {
  requestedFps: 50.24,
  receivedFps: 40.25,
  presentedFps: 30.26,
  videoMode: "active",
} as const;

test("rounds each FPS value independently to one decimal", () => {
  assert.deepEqual(frameRates(60.04, evidence), {
    target: 60, requested: 50.2, received: 40.3, presented: 30.3, mode: "active",
  });
  assert.equal(frameRates(Number.MAX_VALUE, evidence).target, Number.MAX_VALUE);
});

test("keeps missing reports separate and never substitutes received FPS for presented FPS", () => {
  assert.deepEqual(frameRates(60, { ...evidence, requestedFps: null, presentedFps: null }), {
    target: 60, requested: null, received: 40.3, presented: null, mode: "active",
  });
  assert.equal(frameRates(60, { ...evidence, receivedFps: null }).received, null);
});

test("accepts zero only as a measured FPS and rejects invalid numbers", () => {
  assert.deepEqual(frameRates(0, { ...evidence, requestedFps: 0, receivedFps: 0, presentedFps: 0 }), {
    target: null, requested: null, received: 0, presented: 0, mode: "active",
  });
  for (const value of [-1, NaN, Infinity, -Infinity]) {
    assert.deepEqual(frameRates(value, {
      ...evidence, requestedFps: value, receivedFps: value, presentedFps: value,
    }), {
      target: null, requested: null, received: null, presented: null, mode: "active",
    });
  }
});

test("hides presentation in background and all report values while paused", () => {
  assert.deepEqual(frameRates(60, { ...evidence, videoMode: "background" }), {
    target: 60, requested: 50.2, received: 40.3, presented: null, mode: "background",
  });
  assert.deepEqual(frameRates(60, { ...evidence, videoMode: "paused" }), {
    target: 60, requested: null, received: null, presented: null, mode: "paused",
  });
});

test("keeps a positive report below display precision distinct from zero", () => {
  const rates = frameRates(30, { ...evidence, receivedFps: 0.01, presentedFps: 0 });
  assert.equal(rates.received, 0.01);
  assert.equal(rates.presented, 0);
});
