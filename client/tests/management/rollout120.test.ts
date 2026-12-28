import assert from "node:assert/strict";
import { test } from "node:test";
import type { BulkPreflightItem, BulkPreflightPage } from "../../src/components/management/contracts.ts";
import { rolloutFollowup } from "../../src/components/management/rolloutFollowup.ts";
import { rolloutPlan } from "../../src/components/management/rolloutPlan.ts";
import { stageEvidence } from "../../src/components/management/rolloutStageEvidence.ts";

const baselineAt = "2026-12-27T00:30:00.000Z";
const followupAt = "2026-12-27T00:31:00.000Z";

function device(index: number, receivedAt: string, arch: "arm64" | "other", met: boolean) {
  return {
    id: `device-${index}`, generation: index + 1, os: "macos", status: "enough",
    preflight: { arch, requiredMiB: 256, space: "enough", receivedAt, screen: "granted", input: "granted" },
    versionEvidence: { source: "desktop", version: met ? "2.0.0" : "1.0.0", target: "2.0.0",
      state: met ? "met" : "below", receivedAt },
  } satisfies BulkPreflightItem;
}

test("120-device follow-up preserves original exclusions, stage membership and denominators", () => {
  const excluded = [0, 15, 30, 45, 60, 75, 90, 119];
  const original: BulkPreflightPage = {
    scopeRevision: "scope-1", asOf: baselineAt,
    items: Array.from({ length: 120 }, (_, index) =>
      device(index, baselineAt, excluded.includes(index) ? "other" : "arm64", false)),
  };
  const eligible = original.items.filter((_, index) => !excluded.includes(index));
  const sizes = [5, 20, 40, 47];
  const plan = rolloutPlan(original);
  assert.ok(plan);
  assert.equal(plan.total, 120);
  assert.deepEqual(plan.excluded.map(({ index, reason }) => [index, reason]),
    excluded.map(index => [index, "architecture"]));
  assert.equal(plan.groups.length, 1);
  assert.deepEqual(plan.groups[0].stages.map(stage => stage.length), sizes);

  const belowId = eligible[24].id;
  const unverifiedId = eligible[64].id;
  const current: BulkPreflightPage = {
    ...original, asOf: followupAt,
    items: original.items.map(({ id }, index) => device(index, followupAt,
      id === unverifiedId ? "other" : "arm64", !excluded.includes(index) && id !== belowId)),
  };
  const result = rolloutFollowup(original, current);
  assert.ok(result);
  const [first, second, ...rest] = current.items;
  assert.equal(rolloutFollowup(original, { ...current, items: [second, first, ...rest] }), null);
  assert.equal(result.excluded, 8);
  assert.deepEqual(result.rows.map(({ id, generation }) => ({ id, generation })),
    eligible.map(({ id, generation }) => ({ id, generation })));
  assert.equal(result.rows[24].outcome, "below");
  assert.equal(result.rows[64].outcome, "unverified");

  const stages = sizes.map((_, stage) => result.rows.filter(row => row.stage === stage));
  let offset = 0;
  for (const [stage, size] of sizes.entries()) {
    assert.deepEqual(stages[stage].map(row => row.id), eligible.slice(offset, offset + size).map(item => item.id));
    offset += size;
  }
  assert.deepEqual(stages.map(stage => stageEvidence(stage)), [
    { total: 5, met: 5, required: 5, shortfall: 0, unresolved: 0 },
    { total: 20, met: 19, required: 20, shortfall: 1, unresolved: 0 },
    { total: 40, met: 39, required: 39, shortfall: 0, unresolved: 1 },
    { total: 47, met: 47, required: 45, shortfall: 0, unresolved: 0 },
  ]);
});
