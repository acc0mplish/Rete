import assert from "node:assert/strict";
import { test } from "node:test";
import type { PolicyFeatureRow } from "../../src/components/management/policyFeatures.ts";
import { policyTransitions, type TransitionKind } from "../../src/components/management/policyTransitions.ts";

const earlierAt = "2026-12-27T00:10:00.000Z";
const latestAt = "2026-12-27T00:20:00.000Z";

const previous: PolicyFeatureRow = {
  sequence: 4,
  receivedAt: earlierAt,
  module: "terminal",
  status: "permission-required",
  effective: "approval_required",
  version: 1,
  kind: "other",
};
const current: PolicyFeatureRow = { ...previous, sequence: 5, receivedAt: latestAt };

test("compares each module against its own preceding sequence in input order without mutation", () => {
  const clipboard: PolicyFeatureRow = {
    ...previous, module: "clipboard.text-image", status: "available", effective: "allow",
  };
  const rows = [
    { ...current, status: "available" as const },
    { ...clipboard, sequence: 5, receivedAt: latestAt, effective: "deny" as const, kind: "review" as const },
    previous,
    clipboard,
  ];
  const snapshot = structuredClone(rows);
  rows.forEach(Object.freeze);
  assert.deepEqual(policyTransitions(Object.freeze(rows)), ["feature", "policy", "unknown", "unknown"]);
  assert.deepEqual(rows, snapshot);
});

test("classifies version-only changes, simultaneous changes, and equal receipt times", () => {
  const cases = [
    [{ version: 2 }, "same"],
    [{ status: "policy-blocked", effective: "deny" }, "both"],
    [{ receivedAt: earlierAt, effective: "allow" }, "policy"],
  ] satisfies [Partial<PolicyFeatureRow>, TransitionKind][];

  for (const [override, expected] of cases) {
    assert.deepEqual(policyTransitions([{ ...current, ...override }, previous]), [expected, "unknown"]);
  }
});

test("does not compare across sequence gaps, modules, or reversed receipt times", () => {
  for (const override of [
    { sequence: 3 },
    { module: "clipboard.text-image" },
    { receivedAt: "2026-12-27T00:30:00.000Z" },
  ] satisfies Partial<PolicyFeatureRow>[]) {
    assert.deepEqual(policyTransitions([current, { ...previous, ...override }]), ["unknown", "unknown"]);
  }
});

test("requires reported feature status and effective policy on both rows", () => {
  for (const missing of [{ status: null }, { effective: null }]) {
    assert.deepEqual(
      policyTransitions([{ ...current, ...missing, kind: "missing" }, previous]),
      ["unknown", "unknown"],
    );
    assert.deepEqual(
      policyTransitions([current, { ...previous, ...missing, kind: "missing" }]),
      ["unknown", "unknown"],
    );
  }
});
