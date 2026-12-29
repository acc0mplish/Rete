import assert from "node:assert/strict";
import { test } from "node:test";
import type { Codec } from "../src/lib/api.ts";
import { bestCodec, codecUsable } from "../src/lib/codec.ts";
import { codecProfile } from "../src/lib/codec-compatibility.ts";

test("profiles record a real helper fallback and a supported selection without changing settings", () => {
  const settings = Object.freeze({ codec: "av1" as const, fps: 60 });
  const decodersA: Codec[] = ["av1", "h265", "h264"];
  const hostA: Codec[] = ["h265", "h264"];
  assert.equal(codecUsable(settings.codec, decodersA, hostA), false);
  const fallback = bestCodec(decodersA, hostA);
  assert.equal(fallback, "h265");
  const profileA = codecProfile(fallback, decodersA, {
    selectedCodec: settings.codec,
    hostCodecs: hostA, requestedCodec: fallback, encoderCodec: "h264",
  });

  const decodersB: Codec[] = ["av1", "h264"];
  const hostB: Codec[] = ["av1", "h264"];
  assert.equal(codecUsable(settings.codec, decodersB, hostB), true);
  const profileB = codecProfile(settings.codec, decodersB, {
    hostCodecs: hostB, requestedCodec: settings.codec, encoderCodec: settings.codec,
  });

  assert.deepEqual([profileA.selected, profileA.requested, profileA.encoder], ["av1", "h265", "h264"]);
  assert.deepEqual([profileA.requestReason, profileA.encoderReason], ["hostMissing", "encoderChanged"]);
  assert.deepEqual(profileA.support[0], { codec: "av1", controller: true, host: false });
  assert.deepEqual([profileB.selected, profileB.requested, profileB.encoder], ["av1", "av1", "av1"]);
  assert.deepEqual([profileB.requestReason, profileB.encoderReason], ["selectedRequested", "encoderMatches"]);
  assert.deepEqual(profileB.support[0], { codec: "av1", controller: true, host: true });
  assert.deepEqual([settings.codec, settings.fps], ["av1", 60]);

  hostA.push("av1");
  decodersA.length = 0;
  assert.deepEqual(profileA.support[0], { codec: "av1", controller: true, host: false });
});

test("missing evidence stays unknown and an empty host report remains distinct", () => {
  const evidence = { requestedCodec: null, encoderCodec: null };
  const missing = codecProfile("av1", [], evidence);
  assert.deepEqual(missing.support[0], { codec: "av1", controller: null, host: null });
  assert.deepEqual([missing.requestReason, missing.encoderReason], ["requestMissing", "encoderMissing"]);

  const empty = codecProfile("av1", ["h264"], { ...evidence, hostCodecs: [] });
  assert.deepEqual(empty.support[0], { codec: "av1", controller: false, host: false });

  const provisional = codecProfile("av1", ["av1"], { requestedCodec: "h264", encoderCodec: null });
  assert.equal(codecUsable("av1", ["av1"]), true);
  assert.equal(provisional.support[0].host, null);
  assert.equal(provisional.requestReason, "requestChanged");
});

test("captures only codec data and distinguish a reported encoder from a missing request", () => {
  const report = {
    requestedCodec: null,
    encoderCodec: "h264" as const,
    deviceName: "Private device",
    address: "Private address",
  };
  const profile = codecProfile("h265", ["h264"], report);
  assert.equal(profile.encoderReason, "encoderWithoutRequest");
  assert.doesNotMatch(JSON.stringify(profile), /Private|deviceName|address/);
});
