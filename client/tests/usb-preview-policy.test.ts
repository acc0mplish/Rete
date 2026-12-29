import assert from "node:assert/strict";
import { test } from "node:test";
import {
  canAttachSerialPreview, createSerialPreview, serialPreviewStatus, unsupportedUsbKinds,
  updateSerialPreview as update, type SerialPreviewGates as Gates,
} from "../src/lib/usb-preview-policy.ts";

const allowed: Gates = {
  featureEnabled: true, runtimeEnabled: true, policyAllows: true, freeTier: true,
  controllerSupported: true, hostSupported: true, auditAvailable: true,
};
const attach = { type: "attach", device: { kind: "syntheticSerialInstrument" } } as const;
const measurement = { milliunits: 1234, unit: "volt" };

function pending() {
  const state = update(createSerialPreview("session-1", allowed), attach);
  assert.ok(state.attachment);
  return { state, generation: state.attachment.generation };
}

function active() {
  const { state, generation } = pending();
  const approved = update(state, { type: "approve", generation });
  return { state: update(approved, { type: "sample", generation, measurement }), generation };
}

test("only a synthetic instrument can enter approval", () => {
  const state = createSerialPreview("session-1", allowed);
  for (const kind of [...unsupportedUsbKinds, "physicalSerialInstrument"]) {
    const blocked = update(state, { type: "attach", device: { kind } });
    assert.equal(blocked.attachment, undefined);
    assert.deepEqual(serialPreviewStatus(blocked), {
      state: "rejected", reason: kind === "physicalSerialInstrument" ? "unknownDevice" : kind,
    });
    assert.equal(serialPreviewStatus(update(blocked, attach)).state, "pending");
  }
});

test("approval binds to one attachment and only bounded numeric samples", () => {
  const { state, generation } = pending();
  assert.equal(update(state, { type: "sample", generation, measurement }), state);
  assert.equal(update(state, { type: "approve", generation: Symbol() }), state);
  const approved = update(state, { type: "approve", generation });
  assert.equal(update(approved, attach), approved);
  for (const invalid of [
    { ...measurement, milliunits: Infinity },
    { ...measurement, milliunits: 1_000_000_001 },
    { ...measurement, unit: "raw device text" },
  ]) {
    assert.equal(update(approved, { type: "sample", generation, measurement: invalid }), approved);
  }
  assert.deepEqual(serialPreviewStatus(active().state), { state: "active", measurement });
});

test("unplug preserves session, revoke allows cleanup, and reattach requires fresh confirmation", () => {
  const { state, generation } = active();
  const revoked = update(state, { type: "revoke", generation });
  assert.deepEqual(serialPreviewStatus(revoked), { state: "revoked" });
  assert.equal(update(revoked, { type: "approve", generation }), revoked);
  assert.equal(update(revoked, { type: "sample", generation, measurement }), revoked);

  for (const connected of [state, revoked]) {
    const unplugged = update(connected, { type: "unplug", generation });
    assert.equal(unplugged.session, state.session);
    assert.deepEqual(serialPreviewStatus(unplugged), { state: "disconnected" });
    const replacement = update(unplugged, attach);
    const next = replacement.attachment?.generation;
    assert.ok(next);
    assert.notEqual(next, generation);
    assert.equal(update(replacement, { type: "approve", generation }), replacement);
    const approved = update(replacement, { type: "approve", generation: next });
    assert.equal(update(approved, { type: "sample", generation, measurement }), approved);
    assert.deepEqual(serialPreviewStatus(approved), { state: "active", measurement: undefined });
  }
});

test("each gate loss clears the stored reading and recovery keeps approval revoked", () => {
  const reasons = {
    featureEnabled: "featureDisabled", runtimeEnabled: "runtimeDisabled",
    policyAllows: "policyDenied", freeTier: "freeTierRequired",
    controllerSupported: "unsupportedPeer", hostSupported: "unsupportedPeer",
    auditAvailable: "auditUnavailable",
  } satisfies Record<keyof Gates, string>;
  const { state, generation } = active();
  assert.equal(update(state, { type: "gates", gates: { ...allowed } }), state);
  for (const gate of Object.keys(reasons) as (keyof Gates)[]) {
    const denied = update(state, { type: "gates", gates: { ...allowed, [gate]: false } });
    assert.deepEqual(serialPreviewStatus(denied), { state: "rejected", reason: reasons[gate] });
    assert.deepEqual(denied.attachment, { generation, state: "revoked" });
    assert.equal(update(denied, { type: "sample", generation, measurement }), denied);
    assert.equal(canAttachSerialPreview(update(denied, { type: "unplug", generation })), false);
    const restored = update(denied, { type: "gates", gates: allowed });
    assert.deepEqual(serialPreviewStatus(restored), { state: "revoked" });
    assert.equal(update(restored, { type: "approve", generation }), restored);
  }
});

test("changing sessions drops the attachment and old events cannot affect the new session", () => {
  const { state, generation } = active();
  const switched = update(state, { type: "session", session: "session-2" });
  assert.deepEqual(serialPreviewStatus(switched), { state: "disconnected" });
  const replacement = update(switched, attach);
  assert.equal(update(replacement, { type: "unplug", generation }), replacement);
  assert.equal(update(replacement, { type: "approve", generation }), replacement);
  assert.equal(update(replacement, { type: "sample", generation, measurement }), replacement);
});
