import assert from "node:assert/strict";
import test from "node:test";
import { visiblePolicyFreshness, type PolicyFreshnessProjection } from "../../management/policyFreshness.ts";

const scope = { scopeRevision: "a".repeat(64), organizationId: "org", deviceId: "fixture", generation: 1 };
const lastReportAt = "2026-12-30T00:00:00.000Z";
const projection: PolicyFreshnessProjection = {
  ...scope,
  issued: { module: "terminal", version: 7, action: "allow",
    issuedAt: Date.parse("2026-12-26T23:59:59.000Z"), expiresAt: Date.parse("2026-12-27T00:00:00.000Z") },
  applied: { action: "allow", receivedAt: lastReportAt, revocationSyncedAt: Date.parse(lastReportAt) },
  expiry: "stale", revocation: "current", risk: "policy_denied",
};

test("preserves the applied receipt independently of the stale risk", () => {
  assert.equal(visiblePolicyFreshness(projection, scope, lastReportAt), projection);
  const unreported = { ...projection, applied: null, revocation: "missing" } as const;
  assert.equal(visiblePolicyFreshness(unreported, scope, null), unreported);
  const missing = { ...unreported, issued: null, expiry: "missing", risk: null } as const;
  assert.equal(visiblePolicyFreshness(missing, scope, null), missing);
});

test("suppresses stale scope and incompatible receipts or diagnostics", () => {
  for (const changed of [
    { scopeRevision: "b".repeat(64) }, { organizationId: "elsewhere" },
    { deviceId: "other" }, { generation: 2 },
  ]) {
    assert.equal(visiblePolicyFreshness(projection, { ...scope, ...changed }, lastReportAt), null);
  }
  assert.equal(visiblePolicyFreshness(projection, scope, null), null);
  assert.equal(visiblePolicyFreshness(projection, scope, "2026-12-30T00:00:01.000Z"), null);
  for (const changed of [
    { issued: null }, { applied: null }, { expiry: "missing" }, { risk: null },
    { applied: { ...projection.applied!, action: "deny" } },
  ] as const) {
    assert.equal(visiblePolicyFreshness({ ...projection, ...changed }, scope, lastReportAt), null);
  }
});
