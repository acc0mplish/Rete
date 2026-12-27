import assert from "node:assert/strict";
import { test } from "node:test";
import type { ReportWatchAuditItem, ReportWatchAuditPage } from "../../src/components/management/contracts.ts";
import { validateReportWatchAuditPage } from "../../src/components/management/useReportWatchAudit.ts";

const binding = { id: "pc1", generation: 2, revision: "current-control" };
const scopeRevision = "current-scope";
const waiting: ReportWatchAuditItem = {
  operationId: "12345678-1234-4234-8234-123456789abc",
  state: "waiting",
  actor: "self",
  recordedAt: "2026-12-27T00:01:00.000Z",
  sequence: null,
};
const received: ReportWatchAuditItem = {
  ...waiting, state: "received", actor: "system", recordedAt: "2026-12-27T00:00:00.000Z", sequence: 4,
};
const first: ReportWatchAuditPage = {
  ...binding, scopeRevision, total: 21,
  items: [received, waiting, ...Array.from({ length: 18 }, (_, index) => ({
    ...waiting,
    operationId: `12345678-1234-4234-8234-${String(index).padStart(12, "0")}`,
  }))],
  nextCursor: "next-page",
};
const second: ReportWatchAuditPage = {
  ...first, items: [{ ...waiting, operationId: "12345678-1234-4234-8234-123456789abd" }], nextCursor: null,
};

test("preserves server order and separate transitions across a 20 + 1 history", () => {
  assert.deepEqual(validateReportWatchAuditPage(first, binding, scopeRevision, [null]), { ok: true, data: first });
  assert.deepEqual(validateReportWatchAuditPage(second, binding, scopeRevision, [null, "next-page"]),
    { ok: true, data: second });
  const empty = { ...first, total: 0, items: [], nextCursor: null };
  assert.deepEqual(validateReportWatchAuditPage(empty, binding, scopeRevision, [null]), { ok: true, data: empty });
});

test("returns the standard permission error for stale scope even if the binding also changed", () => {
  const page = { ...first, scopeRevision: "previous-scope", revision: "previous-control" };
  assert.deepEqual(validateReportWatchAuditPage(page, binding, scopeRevision, [null]),
    { ok: false, error: { status: 403, code: "forbidden" } });
});

test("hides rows when device, generation or control revision disagrees with detail", () => {
  for (const change of [{ id: "pc2" }, { generation: 1 }, { revision: "previous-control" }]) {
    assert.deepEqual(validateReportWatchAuditPage({ ...first, ...change }, binding, scopeRevision, [null]),
      { ok: true, data: null });
  }
});

test("rejects inconsistent page sizes and cursor chains", () => {
  const cases = [
    [{ ...first, items: first.items.slice(1) }, [null]],
    [{ ...first, nextCursor: null }, [null]],
    [{ ...first, nextCursor: "x".repeat(513) }, [null]],
    [{ ...first, total: 41 }, [null, "next-page"]],
    [{ ...second, nextCursor: "extra" }, [null, "next-page"]],
    [{ ...second, total: 20, items: [] }, [null, "next-page"]],
  ] as const;
  for (const [page, cursors] of cases) {
    assert.deepEqual(validateReportWatchAuditPage(page, binding, scopeRevision, cursors),
      { ok: false, error: { status: 503, code: "unavailable" } });
  }
});
