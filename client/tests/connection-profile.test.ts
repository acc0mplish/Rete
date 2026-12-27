import assert from "node:assert/strict";
import test from "node:test";
import type { Codec, QualitySettings } from "../src/lib/api.ts";
import { resolveQuality } from "../src/lib/connection-profile.ts";

const fallback: QualitySettings = { fps: 30, bitrateKbps: 4000, maxShort: 1080, adaptive: true, codec: "h264" };
const saved: QualitySettings = { ...fallback, fps: 60, codec: "av1" };
const policy: QualitySettings = { ...fallback, fps: 15, adaptive: false };
const decoders = ["h264", "av1", "av1High"] as const;
const input = { fallback, decoders, useSaved: true };

test("policy takes precedence and invalid policy blocks resolution", () => {
  assert.deepEqual(resolveQuality({ ...input, saved, policy }), { source: "policy", quality: policy, stale: false });
  assert.deepEqual(resolveQuality({ ...input, policy, useSaved: false }), { source: "policy", quality: policy, stale: false });
  assert.equal(resolveQuality({ ...input, saved, policy: { ...policy, fps: 1 } }), null);
});

test("reconnection uses the latest saved quality unless global is selected for this attempt", () => {
  assert.deepEqual(resolveQuality({ ...input, saved }), { source: "device", quality: saved, stale: false });
  assert.deepEqual(resolveQuality({ ...input, saved, useSaved: false }), { source: "global", quality: fallback, stale: false });
  const updated = { ...fallback, bitrateKbps: 1200 };
  assert.deepEqual(resolveQuality({ ...input, saved: updated }), { source: "device", quality: updated, stale: false });
});

test("only a rejected saved candidate marks global fallback stale", () => {
  const invalid = { ...saved, fps: 25 };
  for (const candidate of [null, undefined]) {
    assert.deepEqual(resolveQuality({ ...input, saved: candidate, policy: null }), { source: "global", quality: fallback, stale: false });
  }
  assert.deepEqual(resolveQuality({ ...input, saved: invalid }), { source: "global", quality: fallback, stale: true });
  assert.deepEqual(resolveQuality({ ...input, saved: invalid, useSaved: false }), { source: "global", quality: fallback, stale: false });
  assert.deepEqual(resolveQuality({ ...input, saved: invalid, policy }), { source: "policy", quality: policy, stale: false });
});

test("every source returns a fresh copy containing only the five quality fields", () => {
  const polluted = Object.freeze({ ...fallback, drawCursor: true, videoPaused: true, extra: "ignored" });
  for (const resolution of [
    resolveQuality({ ...input, fallback: polluted }),
    resolveQuality({ ...input, saved: polluted }),
    resolveQuality({ ...input, policy: polluted }),
  ]) {
    assert.deepEqual(resolution?.quality, fallback);
    assert.notStrictEqual(resolution?.quality, polluted);
    assert.notStrictEqual(resolution?.quality, fallback);
  }
});

test("validation rejects invalid settings from every source", () => {
  const invalidSettings = [
    { ...fallback, fps: "30" },
    { ...fallback, fps: 25 },
    { ...fallback, bitrateKbps: 499 },
    { ...fallback, bitrateKbps: 100001 },
    { ...fallback, bitrateKbps: 500.5 },
    { ...fallback, bitrateKbps: Infinity },
    { ...fallback, maxShort: 480 },
    { ...fallback, adaptive: 1 },
    { ...fallback, codec: "h265" },
    { ...fallback, codec: "unknown" },
    { ...fallback, codec: "av1High" },
    {},
  ] as QualitySettings[];

  for (const invalid of invalidSettings) {
    assert.equal(resolveQuality({ ...input, fallback: invalid }), null);
    assert.equal(resolveQuality({ ...input, policy: invalid, saved }), null);
    assert.deepEqual(resolveQuality({ ...input, saved: invalid }), { source: "global", quality: fallback, stale: true });
    assert.equal(resolveQuality({ ...input, saved: invalid, fallback: invalid }), null);
  }

  const unknown = "unknown" as Codec;
  assert.equal(resolveQuality({ ...input, fallback: { ...fallback, codec: unknown }, decoders: [unknown] }), null);
  assert.equal(resolveQuality({ ...input, decoders: [] }), null);
});

test("validation accepts the UI choices and inclusive bitrate limits", () => {
  const resolutions = [0, 720, 1080, 1440, 2160];
  const codecs = ["h264", "h265", "av1", "riv"] as const;
  for (const fps of [15, 24, 30, 60, 90, 120]) {
    for (const maxShort of resolutions) {
      for (const codec of codecs) {
        for (const bitrateKbps of [500, 100000]) {
          const quality = { fps, bitrateKbps, maxShort, adaptive: false, codec };
          assert.deepEqual(resolveQuality({ fallback: quality, decoders: codecs, useSaved: false }), {
            source: "global", quality, stale: false,
          });
        }
      }
    }
  }
});
