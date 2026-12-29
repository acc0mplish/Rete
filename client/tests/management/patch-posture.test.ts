import assert from "node:assert/strict";
import { test } from "node:test";
import { parsePatchPosture, patchSelectionKey } from "../../management/patchPosture.ts";

const selection = {
  organizationId: "fixture-org", scopeRevision: "fixture-scope", approvalRevision: "fixture-approval",
  deviceId: "fixture-device", productId: "fixture-product",
};
const posture = {
  ...selection, status: "noncompliant", reason: "version-not-approved", version: "1.2",
  observedAt: 33, failure: "verification-failed", recheck: "required", reboot: "deferred", activity: "idle",
};

test("approval, organization, scope and target all bind the rendered response", () => {
  assert.deepEqual(parsePatchPosture(posture, selection), posture);
  for (const key of Object.keys(selection) as (keyof typeof selection)[]) {
    const next = { ...selection, [key]: "fixture-other" };
    assert.notEqual(patchSelectionKey(next), patchSelectionKey(selection));
    assert.equal(parsePatchPosture(posture, next), null);
  }
});

test("malformed classifications and unknown responses carrying evidence are discarded", () => {
  const unknown = {
    ...selection, status: "unknown", reason: "not-reported", version: null,
    observedAt: null, failure: null, recheck: "unknown", reboot: "unknown", activity: "unknown",
  };
  assert.deepEqual(parsePatchPosture(unknown, selection), unknown);
  for (const result of [
    { ...unknown, version: "1.2" }, { ...unknown, activity: "active" },
    { ...unknown, reboot: "deferred" }, { ...unknown, reason: "other" },
    { ...unknown, failure: "report-check-failed" }, { ...unknown, recheck: "none" },
    { ...unknown, observedAt: 0 }, { ...unknown, [Symbol("extra")]: true },
    { ...posture, status: "compliant" }, { ...posture, reboot: undefined },
    { ...posture, observedAt: 1.5 }, { ...posture, failure: "external-text" },
    { ...posture, version: "1.2.00" }, { ...posture, version: "1.2-beta" },
    { ...posture, observedAt: Number.MAX_SAFE_INTEGER }, { ...posture, software: [] },
  ]) assert.equal(parsePatchPosture(result, selection), null);
});
