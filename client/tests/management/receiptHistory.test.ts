import assert from "node:assert/strict";
import { test } from "node:test";
import type {
  AssignmentReceipt, ReceiptPage, ReceiptSummary,
} from "../../src/components/management/contracts.ts";
import {
  matchesReceiptSummary, validateReceiptPage,
} from "../../src/components/management/useReceiptHistory.ts";

const summary: ReceiptSummary = {
  operationId: "bc863941-3459-4c2d-a4f4-37fec816f30c",
  completedAt: "2026-12-27T00:00:00Z",
  targetCount: 2,
  updated: 1,
  snapshotHash: "8ce40673d6112e0a5f0a9a31a7b6354879f05be86bc94e6d749a1aa7402c576a",
};

const first: ReceiptPage = {
  scopeRevision: "revision",
  total: 21,
  items: Array.from({ length: 20 }, (_, index) => ({
    ...summary,
    operationId: `bc863941-3459-4c2d-a4f4-${String(index).padStart(12, "0")}`,
  })),
  nextCursor: "second",
};
const second = { ...first, items: [summary], nextCursor: null };

test("accepts the empty first page and a 20 + 1 paginated history", () => {
  for (const [page, cursors] of [
    [first, [null]],
    [second, [null, "second"]],
    [{ ...second, total: 0, items: [] }, [null]],
  ] as const) {
    assert.deepEqual(validateReceiptPage(page, first.scopeRevision, cursors), { ok: true, data: page });
  }
});

test("rejects wrong scope, page lengths and missing, unexpected or repeated cursors", () => {
  const cases = [
    [{ ...first, scopeRevision: "other" }, [null]],
    [{ ...first, items: first.items.slice(1) }, [null]],
    [{ ...first, nextCursor: null }, [null]],
    [{ ...first, nextCursor: "x".repeat(513) }, [null]],
    [{ ...second, nextCursor: "unexpected" }, [null, "second"]],
    [{ ...second, total: 20, items: [] }, [null, "second"]],
    [{ ...first, total: 60, nextCursor: "second" }, [null, "second", "third"]],
    [{ ...first, total: 61, nextCursor: "second" }, [null, "second", "third"]],
  ] as const;
  for (const [page, cursors] of cases) {
    assert.deepEqual(validateReceiptPage(page, first.scopeRevision, cursors), {
      ok: false, error: { status: 503, code: "unavailable" },
    });
  }
});

test("requires every summary field and the applied device filter to agree with detail", () => {
  const receipt: AssignmentReceipt = {
    operationId: summary.operationId,
    completedAt: summary.completedAt,
    snapshotHash: summary.snapshotHash,
    updated: summary.updated,
    targets: [
      { id: "device-a", generation: 1, outcome: "updated" },
      { id: "device-b", generation: 2, outcome: "unchanged" },
    ],
  };
  assert.equal(matchesReceiptSummary(summary, receipt, ""), true);
  assert.equal(matchesReceiptSummary(summary, receipt, "device-b"), true);
  assert.equal(matchesReceiptSummary(summary, receipt, "device"), false);
  for (const mismatch of [
    { operationId: "other" },
    { completedAt: "2026-12-27T01:00:00Z" },
    { snapshotHash: "other" },
    { updated: 0 },
    { targets: receipt.targets.slice(1) },
  ]) {
    assert.equal(matchesReceiptSummary(summary, { ...receipt, ...mismatch }, ""), false);
  }
});
