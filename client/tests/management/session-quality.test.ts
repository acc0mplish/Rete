import assert from "node:assert/strict";
import { test } from "node:test";
import { createSessionQuality, readFreshQuality } from "../../management/sessionQuality.ts";

const observedAt = 1_800_000_000_000;
const principal = { operatorId: "assigned" };
const authority = { principal, assignmentId: "assignment", sessionId: "session", expiresAt: observedAt + 30_000 };
const sample = { observedAt, rttMs: 60_000, lossPermille: 1_000, codec: "av1High" };

test("only the current assigned login can read the exact detached DTO", () => {
  const source = createSessionQuality(authority, () => observedAt);
  source.publish({ ...sample, operatorId: "private", device: "private", screen: "private" });
  assert.equal(source.readSessionQuality({ ...principal }, authority.assignmentId), null);
  assert.equal(source.readSessionQuality({ operatorId: "other" }, authority.assignmentId), null);
  assert.equal(source.readSessionQuality(principal, "other"), null);
  const reading = source.readSessionQuality(principal, authority.assignmentId);
  assert.deepEqual(reading, sample);
  assert.notEqual(reading, source.readSessionQuality(principal, authority.assignmentId));
});

test("validates timestamps, exclusive freshness, and metric bounds", () => {
  assert.deepEqual(readFreshQuality(sample, observedAt + 14_999), sample);
  assert.equal(readFreshQuality(sample, observedAt + 15_000), null);
  assert.equal(readFreshQuality(sample, observedAt - 1), null);
  for (const value of [
    { observedAt: observedAt + 0.5 }, { observedAt: Number.MAX_SAFE_INTEGER + 1 },
    { observedAt: String(observedAt) }, { observedAt: NaN },
    { rttMs: -1 }, { rttMs: 60_001 }, { rttMs: 1.5 }, { rttMs: "42" },
    { lossPermille: -1 }, { lossPermille: 1_001 }, { lossPermille: 0.5 },
    { codec: "AV1" }, { codec: "vp9" },
  ]) assert.equal(readFreshQuality({ ...sample, ...value }, observedAt), null);
  for (const codec of ["av1", "h265", "h264", "av1High", "riv"]) {
    const value = { observedAt, rttMs: 0, lossPermille: 0, codec };
    assert.deepEqual(readFreshQuality(value, observedAt), value);
  }
});

test("revocation, stop, expiration, and replacement prevent prior reads", () => {
  let now = observedAt;
  for (const end of ["revoke", "stop"] as const) {
    const source = createSessionQuality(authority, () => now);
    source.publish(sample);
    assert.deepEqual(source.readSessionQuality(principal, authority.assignmentId), sample);
    source[end]();
    source.publish(sample);
    assert.equal(source.readSessionQuality(principal, authority.assignmentId), null);
  }
  const short = createSessionQuality({ ...authority, expiresAt: observedAt + 1 }, () => now);
  short.publish(sample);
  now++;
  assert.equal(short.readSessionQuality(principal, authority.assignmentId), null);
  const nextPrincipal = { ...principal };
  const next = createSessionQuality({ ...authority, principal: nextPrincipal }, () => now);
  assert.equal(next.readSessionQuality(nextPrincipal, authority.assignmentId), null);
  next.publish(sample);
  assert.equal(next.readSessionQuality(principal, authority.assignmentId), null);
  assert.deepEqual(next.readSessionQuality(nextPrincipal, authority.assignmentId), sample);
});
