import assert from "node:assert/strict";
import { test } from "node:test";
import { compareTrustReports } from "../src/components/management/trustReportComparison.ts";
import type { TrustRolloutPage, TrustRolloutRow } from "../src/components/management/trustRolloutTypes.ts";

const beforeRow: TrustRolloutRow = {
  id: "device-a", site: "site-a", generation: 1, status: "previous",
  receivedAt: "2026-12-29T00:00:00.000Z",
};
const afterRow: TrustRolloutRow = {
  ...beforeRow, receivedAt: "2026-12-29T00:01:00.000Z",
};

function snapshot(row: TrustRolloutRow, asOf: string): TrustRolloutPage {
  const counts = { target: 0, previous: 0, unexpected: 0, unreported: 0, stale: 0, suspended: 0, outage: 0 };
  counts[row.status]++;
  return {
    scopeRevision: "scope-a", revision: 1, asOf, counts,
    total: 1, offset: 0, device: row.id, matched: 1, items: [row],
  };
}

const before = snapshot(beforeRow, "2026-12-29T00:00:10.000Z");
const after = snapshot(afterRow, "2026-12-29T00:01:10.000Z");

test("returns the original rows and detects receipt advancement with unchanged status", () => {
  const result = compareTrustReports(before, after);
  assert.ok(result);
  assert.equal(result.before, beforeRow);
  assert.equal(result.after, afterRow);
  assert.equal(result.newReport, true);
});

test("accepts equal receipt times without inferring a new report from status", () => {
  const nowStale: TrustRolloutRow = { ...beforeRow, status: "stale" };
  const later = snapshot(nowStale, "2026-12-29T00:04:00.000Z");
  assert.deepEqual(compareTrustReports(before, later), {
    before: beforeRow, after: nowStale, newReport: false,
  });
});

const noReport: TrustRolloutRow = { ...beforeRow, status: "unreported", receivedAt: null };
const missingReceipts: ReadonlyArray<readonly [string, TrustRolloutRow, TrustRolloutRow]> = [
  ["before", noReport, afterRow],
  ["after", beforeRow, noReport],
  ["both", noReport, noReport],
];
for (const [side, first, second] of missingReceipts) {
  test(`accepts a missing receipt on ${side} without inferring a new report`, () => {
    assert.deepEqual(compareTrustReports(snapshot(first, before.asOf), snapshot(second, after.asOf)), {
      before: first, after: second, newReport: false,
    });
  });
}

const list = {
  scopeRevision: after.scopeRevision, revision: after.revision, asOf: after.asOf,
  counts: after.counts, total: 1, offset: 0, items: [afterRow],
};
const mismatches: ReadonlyArray<readonly [string, TrustRolloutPage, TrustRolloutPage]> = [
  ["scope revision changes", before, { ...after, scopeRevision: "scope-b" }],
  ["rollout revision changes", before, { ...after, revision: 2 }],
  ["both rollout revisions are null", { ...before, revision: null }, { ...after, revision: null }],
  ["only the later rollout revision is null", before, { ...after, revision: null }],
  ["the exact device search changes", before, snapshot({ ...afterRow, id: "DEVICE-A" }, after.asOf)],
  ["the returned row does not match the search", before, { ...after, items: [{ ...afterRow, id: "device-b" }] }],
  ["the site changes", before, snapshot({ ...afterRow, site: "site-b" }, after.asOf)],
  ["the generation changes", before, snapshot({ ...afterRow, generation: 2 }, after.asOf)],
  ["the earlier row is missing", { ...before, matched: 0, items: [] }, after],
  ["the later row is missing", before, { ...after, matched: 0, items: [] }],
  ["more than one row is returned", before, { ...after, items: [afterRow, afterRow] }],
  ["the reported match count disagrees", before, { ...after, matched: 0 }],
  ["the device search has no offset-zero result", before, { ...after, offset: 20 }],
  ["both pages are lists", { ...list, asOf: before.asOf, items: [beforeRow] }, list],
  ["a status filter is present with a device", before, { ...after, status: "previous" }],
  ["both pages are status-filtered", { ...list, asOf: before.asOf, status: "previous", matched: 1 },
    { ...list, status: "previous", matched: 1 }],
  ["snapshot time is unchanged", before, { ...after, asOf: before.asOf }],
  ["snapshot time regresses", after, before],
  ["earlier snapshot time is invalid", { ...before, asOf: "invalid" }, after],
  ["later snapshot time is invalid", before, { ...after, asOf: "2026-02-30T00:00:00.000Z" }],
  ["receipt time regresses", before, snapshot({ ...afterRow, receivedAt: "2026-12-28T23:59:59.000Z" }, after.asOf)],
  ["earlier receipt time is invalid", snapshot({ ...beforeRow, receivedAt: "invalid" }, before.asOf), after],
  ["later receipt time is invalid", before, snapshot({ ...afterRow, receivedAt: "invalid" }, after.asOf)],
];

for (const [reason, first, second] of mismatches) {
  test(`rejects a comparison when ${reason}`, () => {
    assert.equal(compareTrustReports(first, second), null);
  });
}
