import assert from "node:assert/strict";
import { test } from "node:test";
import { rolloutConditions, type InstallationEvidence } from "../../management/rolloutConditions.ts";
import type { FollowupRow } from "../../src/components/management/rolloutFollowup.ts";

const baseline = "2026-12-30T00:00:00.000Z";
const startedAt = "2026-12-30T00:01:00.000Z";
const deadline = "2026-12-30T00:16:00.000Z";
const asOf = "2026-12-30T00:20:00.000Z";

function rowsFor(stage: number, count: number, failures = 0): FollowupRow[] {
  return Array.from({ length: count }, (_, index) => ({
    id: `fixture-${index}`, generation: index + 2, os: "macos",
    arch: "arm64", target: "2.0.0", stage, before: "1.0.0",
    after: index < failures ? "1.0.0" : "2.0.0",
    receivedAt: deadline, outcome: index < failures ? "below" : "met",
  }));
}

function evidenceFor(rows: readonly FollowupRow[]) {
  const devices: InstallationEvidence[] = rows.map(({ id, generation, outcome }) => ({
    id, generation, startedAt, finishedAt: deadline, outcome: outcome === "below" ? "failed" : "recovered",
  }));
  return { approvedAt: baseline, devices };
}

test("target reports alone leave installation unknown and preserve confirmed membership", () => {
  const rows = rowsFor(0, 5);
  const snapshot = rows.map(row => ({ ...row }));
  const result = rolloutConditions(rows, baseline, asOf);
  assert.equal(result.status, "unknown");
  assert.equal(result.total, 5);
  assert.equal(result.approved, false);
  assert.equal(result.earliestStart, undefined);
  assert.equal(result.missingStart, 5);
  assert.equal(result.unresolved, 5);
  assert.equal(result.results, null);
  assert.deepEqual(rows, snapshot);
});

test("approval must belong to the current stage window", () => {
  const rows = rowsFor(0, 5);
  const evidence = evidenceFor(rows);
  const stale = rolloutConditions(rows, baseline, asOf, {
    ...evidence, approvedAt: "2026-12-29T23:59:59.999Z",
  });
  assert.equal(stale.approved, false);
  assert.equal(stale.status, "unknown");
  assert.equal(stale.results, null);
  for (const approvedAt of [baseline, startedAt]) {
    assert.equal(rolloutConditions(rows, baseline, asOf, { ...evidence, approvedAt }).status, "met");
  }
});

test("pilot requires actual start, prior approval and recovery within 15 minutes", () => {
  const rows = rowsFor(0, 5);
  const evidence = evidenceFor(rows);
  const onTime = rolloutConditions(rows, baseline, asOf, evidence);
  assert.equal(onTime.status, "met");
  assert.equal(onTime.earliestStart, startedAt);
  assert.deepEqual(onTime.results, { succeeded: 5, failed: 0, late: 0 });

  evidence.devices[0].startedAt = "2026-12-30T00:02:00.000Z";
  rows[0].receivedAt = "2026-12-30T00:16:00.001Z";
  const late = rolloutConditions(rows, baseline, asOf, evidence);
  assert.equal(late.status, "held");
  assert.deepEqual(late.results, { succeeded: 4, failed: 0, late: 1 });

  const noApproval = rolloutConditions(rows, baseline, asOf, { devices: evidence.devices });
  assert.equal(noApproval.status, "unknown");
  assert.equal(noApproval.results, null);
  assert.equal(rolloutConditions(rows, baseline, asOf, {
    ...evidence, approvedAt: deadline,
  }).status, "unknown");
  evidence.devices[0].startedAt = undefined;
  const missing = rolloutConditions(rows, baseline, asOf, evidence);
  assert.equal(missing.status, "unknown");
  assert.equal(missing.missingStart, 1);
});

test("20 devices with one failure meet neither strict rate", () => {
  const rows = rowsFor(1, 20, 1);
  const result = rolloutConditions(rows, baseline, asOf, evidenceFor(rows));
  assert.equal(result.required, 20);
  assert.deepEqual(result.results, { succeeded: 19, failed: 1, late: 0 });
  assert.equal(result.status, "held");
});

test("40 devices with one ordinary failure meet both strict rates", () => {
  const rows = rowsFor(2, 40, 1);
  const result = rolloutConditions(rows, baseline, asOf, evidenceFor(rows));
  assert.equal(result.required, 39);
  assert.deepEqual(result.results, { succeeded: 39, failed: 1, late: 0 });
  assert.equal(result.status, "met");
});

test("47 devices keep their denominator when proof is missing, stale or blocked", () => {
  const rows = rowsFor(3, 47, 2);
  const evidence = evidenceFor(rows);
  const full = rolloutConditions(rows, baseline, asOf, evidence);
  assert.equal(full.required, 45);
  assert.equal(full.status, "met");
  evidence.devices[2].generation++;
  const stale = rolloutConditions(rows, baseline, asOf, evidence);
  assert.equal(stale.status, "unknown");
  assert.equal(stale.total, 47);
  assert.equal(stale.results, null);
  rows[2].outcome = "changed";
  assert.equal(rolloutConditions(rows, baseline, asOf, evidence).status, "held");

  for (const outcome of ["held", "cancelled", "mismatch"] as const) {
    const candidates = rowsFor(3, 47);
    const { devices } = evidenceFor(candidates);
    devices[0].outcome = outcome;
    assert.equal(rolloutConditions(candidates, baseline, asOf, {
      approvedAt: baseline, devices,
    }).status, "held");
  }
});
