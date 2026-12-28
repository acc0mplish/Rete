import assert from "node:assert/strict";
import { test } from "node:test";
import { canRecheck } from "../../src/components/management/batchRecheck.ts";
import { REPORT_STATE_LABELS } from "../../src/components/management/contracts.ts";
import type { BatchWatchItem, BatchWatchPage } from "../../src/components/management/contracts.ts";
import {
  followUpCounts, statusAdvice, statusLabels, type CurrentStatus,
} from "../../src/components/management/followUpStatus.ts";

type FollowUpRow = NonNullable<BatchWatchPage["followUp"]>[number];

const finishedAt = "2026-12-27T00:15:00.000Z";
const item: BatchWatchItem = {
  id: "alpha", generation: 1, state: "expired", watchId: "watch-alpha", finishedAt, sequence: null,
};
const row: FollowUpRow = {
  id: item.id, status: "delayed", lastReportAt: finishedAt, lastSequence: 10,
};
const otherItem = { ...item, id: "beta", watchId: "watch-beta" };
const otherRow: FollowUpRow = { ...row, id: otherItem.id, status: "outage" };
const page: BatchWatchPage = {
  scopeRevision: "scope-1",
  operationId: "00000000-0000-4000-8000-000000000001",
  startedAt: "2026-12-27T00:00:00.000Z",
  snapshotHash: "a".repeat(64),
  asOf: "2026-12-27T01:00:00.000Z",
  items: [item, otherItem],
  followUp: [row, otherRow],
};
const zeros = new Map<CurrentStatus, number>([
  ["normal", 0], ["delayed", 0], ["long-unreported", 0], ["never-reported", 0],
  ["pending", 0], ["suspended", 0], ["outage", 0],
]);

test("current status labels cover the five report states, suspension and collection outage", () => {
  assert.deepEqual(statusLabels, {
    ...REPORT_STATE_LABELS,
    suspended: "보고 정지",
    outage: "수집 장애",
  });
});

test("counts the whole page, including zero counts and repeated statuses", () => {
  for (const status of zeros.keys()) {
    assert.deepEqual(followUpCounts({
      ...page,
      followUp: [{ ...row, status }, { ...otherRow, status }],
    }), new Map(zeros).set(status, 2), status);
  }
  assert.deepEqual(followUpCounts(page), new Map(zeros).set("delayed", 1).set("outage", 1));
  assert.deepEqual(followUpCounts({ ...page, items: [], followUp: [] }), zeros);
});

test("rejects absent or inconsistent current status evidence", () => {
  const invalid: readonly [string, Partial<BatchWatchPage>][] = [
    ["missing follow-up", { followUp: undefined }],
    ["missing as-of time", { asOf: undefined }],
    ["missing row", { followUp: [row] }],
    ["extra row", { followUp: [row, otherRow, { ...row, id: "gamma" }] }],
    ["wrong row order", { followUp: [otherRow, row] }],
    ["wrong row ID", { followUp: [row, { ...otherRow, id: "gamma" }] }],
    ["duplicate follow-up ID", { followUp: [row, { ...otherRow, id: row.id }] }],
    ["aligned duplicate IDs", { items: [item, { ...otherItem, id: item.id }], followUp: [row, row] }],
    ["unknown status", { followUp: [row, { ...otherRow, status: "unknown" as CurrentStatus }] }],
    ["inherited object key", { followUp: [row, { ...otherRow, status: "constructor" as CurrentStatus }] }],
  ];
  for (const [label, changes] of invalid) {
    assert.equal(followUpCounts({ ...page, ...changes }), null, label);
  }
});

test("guidance prioritizes collection outage and preserves the limits of report evidence", () => {
  const outage = statusAdvice("outage");
  assert.match(outage, /사업장.*수집.*(?:먼저|우선)/);
  assert.match(outage, /개별\s*기기.*장애.*(?:단정|판단).*없/);
  assert.match(statusAdvice("suspended"), /정지.*확인/);
  assert.match(statusAdvice("pending"), /기준\s*시각/);

  for (const status of ["delayed", "long-unreported", "never-reported"] as const) {
    const advice = statusAdvice(status);
    assert.match(advice, /보고.*(?:확인|점검)/, status);
    assert.match(advice, /접속\s*(?:불가|여부).*(?:단정|판단|확인).*없/, status);
  }
  assert.match(statusAdvice("normal"), /수신.*현재\s*접속.*(?:확인|단정|보장).*없/);
});

test("current status totals include outage, suspension and pending without allowing recheck", () => {
  const cases = new Map<CurrentStatus, boolean>([
    ["outage", false], ["suspended", false], ["pending", false], ["normal", false],
    ["delayed", true], ["never-reported", true], ["long-unreported", true],
  ]);
  for (const [status, eligible] of cases) {
    const evidence = status === "never-reported" || status === "pending"
      ? { ...row, status, lastReportAt: null, lastSequence: null }
      : { ...row, status };
    assert.deepEqual(followUpCounts({ ...page, items: [item], followUp: [evidence] }), new Map(zeros).set(status, 1));
    assert.equal(canRecheck(item, evidence), eligible, status);
  }
});
