import assert from "node:assert/strict";
import { test } from "node:test";
import { inReviewScope, prepareRolloutRetry, retryReasons } from "../../management/rolloutReview.ts";
import type { RolloutReviewProjection } from "../../management/rolloutReview.ts";

const scope = { principalId: "admin", scopeRevision: "scope-1" };
const failed = { id: "a", generation: 1, registration: "current", outcome: "failed",
  reason: "attempt-expired", evidenceBacked: true, attempt: 1, sequence: null, receivedAt: null } as const;
const review: RolloutReviewProjection = {
  ...scope, operationId: "parent", siteId: "site", group: null, snapshotHash: "hash",
  cutoffAt: "2026-05-01T12:00:00.000Z", asOf: "2026-05-01T12:15:00.000Z",
  block: null, targetCount: 5, unbacked: 1, retries: [],
  counts: { waiting: 0, "in-progress": 0, failed: 3, unreported: 1, checking: 0, success: 0, total: 4 },
  targets: [failed, { ...failed, id: "b", generation: 2 },
    { ...failed, id: "c", reason: "attempt-closed" },
    { ...failed, id: "d", outcome: "unreported" },
    { ...failed, id: "e", evidenceBacked: false }],
};

test("captures only explicit IDs in original order and freezes all confirmation data", () => {
  const ids = new Set(["b", "a"]);
  const selection = prepareRolloutRetry(review, scope, "retry", "attempt-expired", ids);
  assert.ok(selection);
  ids.clear();
  assert.deepEqual(selection, { ...scope, operationId: "retry", snapshotHash: "hash", reason: "attempt-expired",
    targets: [{ id: "a", generation: 1, attempt: 1 }, { id: "b", generation: 2, attempt: 1 }] });
  assert.ok(Object.isFrozen(selection) && Object.isFrozen(selection.targets));
  assert.ok(selection.targets.every(row => Object.isFrozen(row)));
  assert.deepEqual(retryReasons(review), ["attempt-expired", "attempt-closed"]);
});

test("rejects mixed reasons, missing or ineligible targets and mismatched scope", () => {
  const ids = new Set(["a"]);
  for (const selection of [new Set<string>(), ...["c", "d", "e", "unknown"].map(id => new Set(["a", id]))]) {
    assert.equal(prepareRolloutRetry(review, scope, "retry", "attempt-expired", selection), null);
  }
  for (const current of [null, { ...scope, scopeRevision: "scope-2" }, { ...scope, principalId: "other" }]) {
    assert.equal(prepareRolloutRetry(review, current, "retry", "attempt-expired", ids), null);
  }
  assert.equal(prepareRolloutRetry({ ...review, block: "registration-changed" }, scope,
    "retry", "attempt-expired", ids), null);
});

test("synthetic admission decisions stay scoped and do not become retry reasons", () => {
  const recorded: RolloutReviewProjection = {
    ...review,
    admissions: [{ operationId: "parent", id: "a", generation: 1,
      decision: "role-revoked", decidedAt: review.asOf },
    { operationId: "retry", id: "b", generation: 2, decision: "device-paused", decidedAt: review.asOf }],
  };
  assert.equal(inReviewScope(recorded, { ...scope, scopeRevision: "revoked" }), false);
  assert.equal(inReviewScope(recorded, scope), true);
  assert.deepEqual(retryReasons(recorded), retryReasons(review));
  assert.equal(prepareRolloutRetry(recorded, scope, "retry", "device-paused", new Set(["b"])), null);
});
