import assert from "node:assert/strict";
import { test } from "node:test";
import {
  receiptTiming, receiptTimingCounts, type ReceiptTiming,
} from "../../src/components/management/batchReceiptTiming.ts";
import type { BatchWatchItem, BatchWatchPage } from "../../src/components/management/contracts.ts";

type FollowUpRow = NonNullable<BatchWatchPage["followUp"]>[number];

const finishedAt = "2026-12-27T00:15:00.000Z";
const asOf = "2026-12-27T01:00:00.000Z";
const item: BatchWatchItem = {
  id: "alpha", generation: 1, state: "expired", watchId: "watch-alpha", finishedAt, sequence: null,
};
const row: FollowUpRow = { id: item.id, status: "normal", lastReportAt: asOf, lastSequence: 1 };

test("compares receipts with the termination time for every incomplete state", () => {
  const boundaries: readonly [string, ReceiptTiming][] = [
    ["2026-12-27T00:14:59.999Z", "earlier"],
    [finishedAt, "earlier"],
    ["2026-12-27T00:15:00.001Z", "later"],
    [asOf, "later"],
    ["2026-12-27T01:00:00.001Z", "held"],
  ];
  for (const state of ["expired", "interrupted", "cancelled"] as const) {
    for (const status of ["normal", "delayed", "long-unreported"] as const) {
      for (const [lastReportAt, expected] of boundaries) {
        assert.equal(receiptTiming({ ...item, state }, { ...row, status, lastReportAt }, asOf),
          expected, `${state}/${status}/${lastReportAt}`);
      }
    }
  }
  assert.equal(receiptTiming({ ...item, finishedAt: asOf }, row, asOf), "earlier");
  for (const state of ["waiting", "received", "suspended", "busy"] as const) {
    assert.equal(receiptTiming({ ...item, state, finishedAt: null }, row, asOf), "other", state);
  }
});

test("holds unavailable or inconsistent evidence and identifies genuine missing receipts", () => {
  const missing: FollowUpRow = { ...row, status: "never-reported", lastReportAt: null, lastSequence: null };
  assert.equal(receiptTiming(item, missing, asOf), "missing");
  const invalidRows: readonly Partial<FollowUpRow>[] = [
    { status: "outage" }, { status: "suspended" }, { status: "pending" }, { id: "beta" },
    { status: "never-reported", lastReportAt: null }, { status: "never-reported", lastSequence: null },
    { lastReportAt: null }, { lastReportAt: "2026-02-30T00:00:00.000Z" },
    { lastSequence: null }, { lastSequence: 0 }, { lastSequence: -1 }, { lastSequence: 1.5 },
    { lastSequence: Number.MAX_SAFE_INTEGER + 1 },
  ];
  for (const changes of invalidRows) {
    assert.equal(receiptTiming(item, { ...row, ...changes }, asOf), "held", JSON.stringify(changes));
  }
  for (const end of [null, "invalid", "2026-12-27T01:00:00.001Z"]) {
    assert.equal(receiptTiming({ ...item, finishedAt: end }, missing, asOf), "held", String(end));
  }
  assert.equal(receiptTiming(item, missing, "invalid"), "held");
  assert.equal(receiptTiming(item, { ...missing, id: "beta" }, asOf), "held");
});

test("counts the full page, keeps zero buckets and preserves inputs", () => {
  const items = Object.freeze([
    Object.freeze(item),
    Object.freeze({ ...item, id: "beta", state: "cancelled" as const }),
    Object.freeze({ ...item, id: "gamma", state: "received" as const }),
    Object.freeze({ ...item, id: "delta", state: "interrupted" as const }),
  ]);
  const followUp = Object.freeze([
    Object.freeze(row),
    Object.freeze({ ...row, id: "beta", lastReportAt: finishedAt }),
    Object.freeze({ ...row, id: "gamma" }),
    Object.freeze({ ...row, id: "delta", status: "outage" as const }),
  ]);
  const page: BatchWatchPage = Object.freeze({
    scopeRevision: "scope-1",
    operationId: "00000000-0000-4000-8000-000000000001",
    startedAt: "2026-12-27T00:00:00.000Z",
    snapshotHash: "a".repeat(64),
    asOf, items, followUp,
  });
  const zeros = new Map<ReceiptTiming, number>([
    ["later", 0], ["earlier", 0], ["missing", 0], ["held", 0], ["other", 0],
  ]);
  assert.deepEqual(receiptTimingCounts(page), new Map(zeros)
    .set("later", 1).set("earlier", 1).set("held", 1).set("other", 1));
  assert.deepEqual(receiptTimingCounts({
    ...page,
    items: [item],
    followUp: [{ ...row, status: "never-reported", lastReportAt: null, lastSequence: null }],
  }), new Map(zeros).set("missing", 1));
  assert.deepEqual(receiptTimingCounts({ ...page, items: [], followUp: [] }), zeros);
  assert.equal(receiptTimingCounts({ ...page, asOf: undefined }), null);
  assert.equal(receiptTimingCounts({ ...page, followUp: undefined }), null);
  assert.equal(receiptTimingCounts({ ...page, followUp: followUp.slice(1) }), null);
  assert.equal(receiptTimingCounts({ ...page, followUp: [...followUp].reverse() }), null);
  assert.equal(receiptTimingCounts({ ...page, items: [item, item], followUp: [row, row] }), null);
});
