import assert from "node:assert/strict";
import { test } from "node:test";
import { generationFilters, matchesGeneration } from "../../src/components/management/assetBatchInput.ts";
import { matchesAssetEvidence } from "../../src/components/management/assetEvidence.ts";
import type { AssetRecord } from "../../src/components/management/contracts.ts";

const asOf = "2026-12-28T00:00:00Z";
const planned = { kind: "planned", siteId: "fixture-site", name: "Fixture" } satisfies AssetRecord;
const active = {
  ...planned,
  kind: "active",
  generation: 2,
  event: "replaced",
  recordedAt: asOf,
  lastReportAt: "2026-12-27T23:59:59Z",
  suspended: true,
  collectionOutage: true,
} satisfies AssetRecord;
const retired = {
  kind: "retired", siteId: planned.siteId, generation: 2, retiredAt: asOf,
} satisfies AssetRecord;

function matchingFilters(record: AssetRecord | null, expected: number | null) {
  return generationFilters.filter(filter => matchesGeneration(record, expected, filter));
}

test("generation filters distinguish equality and both mismatch directions for active and retired assets", () => {
  assert.deepEqual(generationFilters, ["all", "match", "mismatch", "higher", "lower", "unknown", "omitted"]);
  for (const record of [active, retired]) {
    assert.deepEqual(matchingFilters(record, 1), ["all", "mismatch", "higher"]);
    assert.deepEqual(matchingFilters(record, 2), ["all", "match"]);
    assert.deepEqual(matchingFilters(record, 3), ["all", "mismatch", "lower"]);
  }
});

test("omission takes precedence over an unavailable generation", () => {
  for (const record of [planned, null]) {
    assert.deepEqual(matchingFilters(record, 2), ["all", "unknown"]);
  }
  for (const record of [active, retired, planned, null]) {
    assert.deepEqual(matchingFilters(record, null), ["all", "omitted"]);
  }
});

test("adjacent generations at the safe integer limit compare exactly", () => {
  const max = Number.MAX_SAFE_INTEGER;
  assert.deepEqual(matchingFilters({ ...active, generation: max }, max), ["all", "match"]);
  assert.deepEqual(matchingFilters({ ...active, generation: max }, max - 1), ["all", "mismatch", "higher"]);
  assert.deepEqual(matchingFilters({ ...retired, generation: max - 1 }, max), ["all", "mismatch", "lower"]);
});

test("generation direction intersects existing event and report evidence", () => {
  const rows = [
    { id: "received-higher", record: active, expected: 1 },
    { id: "unreported-higher", record: { ...active, lastReportAt: null }, expected: 1 },
    { id: "received-match", record: active, expected: 2 },
    { id: "received-lower", record: active, expected: 3 },
    { id: "retired-higher", record: retired, expected: 1 },
    { id: "moved-higher", record: { ...active, event: "moved" }, expected: 1 },
  ] satisfies { id: string; record: AssetRecord; expected: number }[];

  for (const [report, expectedIds] of [
    ["received", ["received-higher"]],
    ["none", ["unreported-higher"]],
    ["suspended", ["received-higher", "unreported-higher"]],
    ["outage", ["received-higher", "unreported-higher"]],
  ] as const) {
    const ids = rows.filter(({ record, expected }) =>
      matchesGeneration(record, expected, "higher") &&
      matchesAssetEvidence(record, asOf, "replaced", report),
    ).map(({ id }) => id);
    assert.deepEqual(ids, expectedIds, report);
  }
});
