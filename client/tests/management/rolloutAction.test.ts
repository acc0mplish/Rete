import assert from "node:assert/strict";
import { test } from "node:test";
import type { BulkPreflightItem, BulkPreflightPage } from "../../src/components/management/contracts.ts";
import { rolloutAction, type RolloutAction } from "../../src/components/management/rolloutAction.ts";
import { rolloutFollowup } from "../../src/components/management/rolloutFollowup.ts";

const baselineAt = "2026-12-27T00:30:00.000Z";
const asOf = "2026-12-27T00:31:00.000Z";

function candidate(index: number, receivedAt = baselineAt) {
  return {
    id: `device-${index}`, generation: 1, os: "macos", status: "enough",
    preflight: { arch: "arm64", requiredMiB: 256, space: "enough", receivedAt, screen: "granted", input: "granted" },
    versionEvidence: { source: "desktop", version: "1.0.0", target: "2.0.0", state: "below", receivedAt },
  } satisfies BulkPreflightItem;
}

test("classifies rollout actions by priority without mutating reports", () => {
  const item = candidate(0);
  const unsupported = { ...item.preflight, arch: "other" } as const;
  const unknown = { ...unsupported, input: "unknown" } as const;
  const denied = { ...unknown, screen: "denied" } as const;
  const lowSpace = { ...denied, space: "insufficient" } as const;
  const cases: readonly [RolloutAction, BulkPreflightItem][] = [
    ["evidence", { ...item, status: "stale", preflight: lowSpace }],
    ["evidence", { ...item, preflight: null }],
    ["space", { ...item, status: "insufficient", preflight: lowSpace }],
    ["platform", { ...item, preflight: denied }],
    ["unknown", { ...item, preflight: unknown }],
    ["architecture", { ...item, preflight: unsupported }],
    ["build", { ...item, versionEvidence: { ...item.versionEvidence, source: "other" } }],
    ["build", { ...item, preflight: { ...item.preflight, arch: "x64" },
      versionEvidence: { ...item.versionEvidence, source: "other" } }],
  ];
  for (const [expected, report] of cases) {
    Object.freeze(report.preflight);
    Object.freeze(report.versionEvidence);
    assert.equal(rolloutAction(Object.freeze(report)), expected);
  }
});

test("keeps original rollout candidates and attaches actions only to unverified rows", () => {
  const original = Array.from({ length: 7 }, (_, index) => candidate(index));
  const baseline: BulkPreflightPage = {
    scopeRevision: "scope-1", asOf: baselineAt,
    items: original.map((item, index) => index === 1
      ? { ...item, preflight: { ...item.preflight, arch: "other" } }
      : item),
  };
  const current = original.map((_, index) => candidate(index, asOf));
  const [met, eligible, denied, changed, waiting, below, missingBuild] = current;
  const result = rolloutFollowup(baseline, {
    ...baseline, asOf,
    items: [
      { ...met, versionEvidence: { ...met.versionEvidence, version: "2.0.0", state: "met" } },
      eligible,
      { ...denied, preflight: { ...denied.preflight, screen: "denied" },
        versionEvidence: { ...denied.versionEvidence, version: "2.0.0", state: "met" } },
      { ...changed, generation: 2, preflight: { ...changed.preflight, screen: "denied" } },
      candidate(4, baselineAt),
      below,
      { ...missingBuild, versionEvidence: { ...missingBuild.versionEvidence, source: "other" } },
    ],
  });

  assert.ok(result);
  assert.equal(result.excluded, 1);
  assert.deepEqual(result.rows.map(row => [row.id, row.stage, row.outcome, row.action]), [
    [met.id, 0, "met", undefined],
    [denied.id, 0, "unverified", "platform"],
    [changed.id, 0, "changed", undefined],
    [waiting.id, 0, "waiting", undefined],
    [below.id, 0, "below", undefined],
    [missingBuild.id, 1, "unverified", "build"],
  ]);
  for (const row of result.rows) {
    if (row.outcome !== "unverified") assert.equal(Object.hasOwn(row, "action"), false);
    else assert.equal(row.after, null);
  }
});
