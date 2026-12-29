import assert from "node:assert/strict";
import { test } from "node:test";
import {
  CODEC_CHOICES, CODEC_LABELS, FAILURE_CATEGORIES, codecObservationDevice, currentCodecObservation,
  type CodecObservation,
} from "../../management/codecObservation.ts";

const deviceId = "test-codec-a";
const current: CodecObservation = {
  scopeRevision: 4,
  deviceId,
  generation: 2,
  evidence: { codec: "av1", supported: true, failureCategory: null },
};

test("uses the existing codec labels and bounded failure categories", () => {
  assert.deepEqual(CODEC_CHOICES, ["av1", "h265", "h264", "av1High", "riv"]);
  assert.deepEqual(Object.keys(CODEC_LABELS), ["h264", "h265", "av1", "av1High", "riv"]);
  assert.ok(FAILURE_CATEGORIES.includes("decoderMissing"));
  assert.equal(codecObservationDevice(deviceId), deviceId);
  assert.equal(codecObservationDevice("fixture-codec-b"), "fixture-codec-b");
  for (const invalid of ["", "live-codec-a", "test-", "test-codec/a", "test-codec-a ", " test-codec-a"]) {
    assert.equal(codecObservationDevice(invalid), null);
  }
});

test("accepts a current-scope report, unreported evidence and unsupported evidence", () => {
  assert.deepEqual(currentCodecObservation(current, 4, deviceId), current);
  const unreported: CodecObservation = { ...current, evidence: null };
  assert.deepEqual(currentCodecObservation(unreported, 4, deviceId), unreported);
  const unsupported: CodecObservation = {
    ...current,
    evidence: { codec: "h265", supported: false, failureCategory: "decoderMissing" },
  };
  assert.deepEqual(currentCodecObservation(unsupported, 4, deviceId), unsupported);
  const noCategory: CodecObservation = {
    ...current,
    evidence: { codec: "riv", supported: false, failureCategory: null },
  };
  assert.deepEqual(currentCodecObservation(noCategory, 4, deviceId), noCategory);
});

test("rejects stale scope, misbound devices and evidence outside the allowlist", () => {
  for (const invalid of [
    { ...current, scopeRevision: 5 },
    { ...current, deviceId: "test-codec-b" },
    { ...current, generation: 0 },
    { ...current, generation: 1.5 },
    { ...current, extra: true },
    { ...current, evidence: { ...current.evidence!, video: "test-frame" } },
    { ...current, evidence: { ...current.evidence!, hardwareModel: "test-model" } },
    { ...current, evidence: { ...current.evidence!, systemInfo: "test-system" } },
    { ...current, evidence: { ...current.evidence!, path: "/test/path" } },
    { ...current, evidence: { ...current.evidence!, address: "test-address" } },
    { ...current, evidence: { ...current.evidence!, note: "free text" } },
    { ...current, evidence: { codec: "vp9", supported: true, failureCategory: null } },
    { ...current, evidence: { codec: "av1", supported: "yes", failureCategory: null } },
    { ...current, evidence: { codec: "av1", supported: true, failureCategory: "decoderMissing" } },
    { ...current, evidence: { codec: "av1", supported: false, failureCategory: "free text" } },
    { ...current, evidence: { codec: "av1", supported: false } },
    { ...current, evidence: Array(3) },
    { ...current, evidence: null, status: "unreported" },
  ]) assert.equal(currentCodecObservation(invalid, 4, deviceId), null);
  assert.equal(currentCodecObservation(null, 4, deviceId), null);
  assert.equal(currentCodecObservation(current, 5, deviceId), null);
  assert.equal(currentCodecObservation(current, 4, "test-codec-b"), null);
});

test("display state stays detached from reader mutations across locale changes", () => {
  const backing = structuredClone(current);
  const display = currentCodecObservation(backing, 4, deviceId);
  assert.ok(display?.evidence);
  backing.evidence!.codec = "riv";
  backing.evidence!.supported = false;
  backing.evidence!.failureCategory = "probeFailed";
  backing.evidence = null;
  backing.generation++;
  assert.deepEqual(display, current);
  assert.ok(Object.isFrozen(display) && Object.isFrozen(display.evidence));
  assert.equal(CODEC_LABELS[display.evidence.codec], "AV1");
});
