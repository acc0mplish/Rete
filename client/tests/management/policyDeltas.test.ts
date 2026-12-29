import assert from "node:assert/strict";
import { test } from "node:test";
import type { PolicyFeatureRow } from "../../src/components/management/policyFeatures.ts";
import { policyDeltas, policyTransitions } from "../../src/components/management/policyTransitions.ts";

const previous: PolicyFeatureRow = {
  module: "terminal",
  sequence: 4,
  receivedAt: "2026-12-27T00:10:00.000Z",
  status: "permission-required",
  effective: "approval_required",
  version: 4,
  kind: "other",
};
const current: PolicyFeatureRow = {
  ...previous,
  sequence: 5,
  receivedAt: "2026-12-27T00:20:00.000Z",
  version: 5,
};

test("reports the highest-priority reason without exposing an unusable predecessor", () => {
  const unusableCurrent = { ...current, status: null, receivedAt: "invalid" };
  const cases = [
    { row: unusableCurrent, candidates: [], reason: "no-previous" },
    { row: unusableCurrent, candidates: [{ ...previous, sequence: 3 }], reason: "gap" },
    { row: unusableCurrent, candidates: [{ ...previous, effective: null }], reason: "clock" },
    { row: current, candidates: [{ ...previous, receivedAt: "invalid" }], reason: "clock" },
    { row: current, candidates: [{ ...previous, receivedAt: "2026-12-27T00:30:00.000Z" }], reason: "clock" },
    { row: { ...current, status: null }, candidates: [{ ...previous, effective: null }], reason: "current-missing" },
    { row: { ...current, effective: null }, candidates: [previous], reason: "current-missing" },
    { row: current, candidates: [{ ...previous, status: null }], reason: "previous-missing" },
    { row: current, candidates: [{ ...previous, effective: null }], reason: "previous-missing" },
  ] satisfies { row: PolicyFeatureRow; candidates: PolicyFeatureRow[]; reason: string }[];

  for (const { row, candidates, reason } of cases) {
    const rows = [row, ...candidates];
    assert.deepEqual(policyDeltas(rows)[0], { kind: "unknown", previous: null, reason });
    assert.equal(policyTransitions(rows)[0], "unknown", reason);
  }
});

test("isolates modules when finding adjacent or lower sequences", () => {
  const clipboard: PolicyFeatureRow = { ...previous, module: "clipboard.text-image" };
  const rows = [current, clipboard, { ...clipboard, sequence: 3 }];
  assert.deepEqual(policyDeltas(rows)[0], {
    kind: "unknown", previous: null, reason: "no-previous",
  });

  const older = { ...previous, sequence: 3 };
  assert.deepEqual(policyDeltas([...rows, older])[0], {
    kind: "unknown", previous: null, reason: "gap",
  });
});

test("accepts equal receipt times and classifies version-only changes as same", () => {
  const rows = [{ ...current, receivedAt: previous.receivedAt }, previous];
  assert.deepEqual(policyDeltas(rows)[0], { kind: "same", previous, reason: null });
  assert.deepEqual(policyTransitions(rows), ["same", "unknown"]);
});

test("keeps full-history deltas when the display filter hides predecessors", () => {
  const clipboard: PolicyFeatureRow = { ...previous, module: "clipboard.text-image" };
  const rows = [
    { ...current, status: "policy-blocked", effective: "deny", kind: "review" },
    { ...clipboard, sequence: 5, receivedAt: current.receivedAt, effective: "deny" },
    previous,
    clipboard,
    { ...previous, sequence: 6, status: "policy-blocked", effective: "deny", receivedAt: current.receivedAt, kind: "review" },
  ] satisfies PolicyFeatureRow[];
  const snapshot = structuredClone(rows);
  rows.forEach(Object.freeze);
  Object.freeze(rows);

  const deltas = policyDeltas(rows);
  const visible = rows.flatMap((row, index) => row.kind === "review" ? [deltas[index]] : []);
  assert.deepEqual(visible, [
    { kind: "both", previous, reason: null },
    { kind: "same", previous: rows[0], reason: null },
  ]);
  assert.deepEqual(deltas.map(({ kind }) => kind), ["both", "policy", "unknown", "unknown", "same"]);
  assert.deepEqual(policyTransitions(rows), deltas.map(({ kind }) => kind));
  assert.deepEqual(rows, snapshot);
});
