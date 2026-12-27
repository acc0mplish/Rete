import assert from "node:assert/strict";
import { test } from "node:test";
import type { BulkPreflightItem, BulkPreflightPage } from "../../src/components/management/contracts.ts";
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

function page(items: readonly BulkPreflightItem[], at = baselineAt): BulkPreflightPage {
  return { scopeRevision: "scope-1", asOf: at, items };
}

test("projects mixed outcomes in original group and stage order and keeps original exclusions", () => {
  const original = Array.from({ length: 8 }, (_, index) => candidate(index));
  const before = page(original.map((item, index) => {
    if (index === 1) return { ...item, preflight: { ...item.preflight, arch: "x64" } };
    if (index === 2) return { ...item, preflight: { ...item.preflight, arch: "other" } };
    return item;
  }));
  const current = original.map((_, index) => candidate(index, asOf));
  const after = page(current.map((item, index) => {
    switch (index) {
      case 0: return { ...item, versionEvidence: { ...item.versionEvidence, version: "2.0.0", state: "met" } };
      case 1: return { ...item, preflight: { ...item.preflight, arch: "x64" } };
      case 3: return original[index];
      case 4: return { ...item, status: "missing", preflight: null };
      case 5: return { ...item, generation: 2 };
      default: return item;
    }
  }), asOf);

  const result = rolloutFollowup(before, after);
  assert.ok(result);
  assert.deepEqual({ baselineAt: result.baselineAt, asOf: result.asOf, excluded: result.excluded },
    { baselineAt, asOf, excluded: 1 });
  assert.deepEqual(result.rows.map(({ id, stage, outcome, after, receivedAt }) => [id, stage, outcome, after, receivedAt]), [
    ["device-0", 0, "met", "2.0.0", asOf],
    ["device-3", 0, "waiting", null, null],
    ["device-4", 0, "unverified", null, null],
    ["device-5", 0, "changed", null, null],
    ["device-6", 0, "below", "1.0.0", asOf],
    ["device-7", 1, "below", "1.0.0", asOf],
    ["device-1", 0, "below", "1.0.0", asOf],
  ]);
  assert.deepEqual(result.rows[3], {
    id: "device-5", generation: 1, os: "macos", arch: "arm64", target: "2.0.0",
    stage: 0, before: "1.0.0", after: null, receivedAt: null, outcome: "changed",
  });
});

test("rejects mismatched scope, time, IDs, order, duplicates and malformed evidence", () => {
  const first = candidate(0);
  const second = candidate(1);
  const before = page([first, second]);
  const future = candidate(1, "2026-12-27T00:31:00.001Z");
  const invalidPages = [
    { ...before, scopeRevision: "scope-2" },
    page([first, second], "2026-12-27T00:29:59.999Z"),
    page([first, second], "2026-12-27T00:31:00Z"),
    page([first]),
    page([first, candidate(2)]),
    page([second, first]),
    page([first, first]),
    page([first, { ...second, versionEvidence: { ...second.versionEvidence, state: "met" } }]),
    page([first, { ...future, status: "outage", preflight: null }], asOf),
  ];
  for (const invalid of invalidPages) assert.equal(rolloutFollowup(before, invalid), null);
  assert.equal(rolloutFollowup(page([first, first]), before), null);
  assert.equal(rolloutFollowup(page([first, future]), before), null);
  assert.equal(rolloutFollowup(before, before)?.rows[0].outcome, "waiting");
});

test("returns an empty projection when the original draft had no candidates", () => {
  const item = candidate(0);
  const excluded = { ...item, preflight: { ...item.preflight, arch: "other" } } satisfies BulkPreflightItem;
  assert.deepEqual(rolloutFollowup(page([excluded]), page([candidate(0, asOf)], asOf)), {
    baselineAt, asOf, excluded: 1, rows: [],
  });
});
