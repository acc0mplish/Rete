import assert from "node:assert/strict";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer } from "vite";
import type { BatchHistoryItem, BatchHistoryPage, BatchWatchPage } from "../../src/components/management/contracts.ts";

const vite = await createServer({
  root: fileURLToPath(new URL("../..", import.meta.url)),
  configFile: false,
  plugins: [react()],
  server: { middlewareMode: true, ws: false, watch: null },
  appType: "custom",
});
after(() => vite.close());

const { BatchHistory, BatchHistoryRows, settleBatchHistory } = await vite.ssrLoadModule("/src/components/management/BatchHistory.tsx") as
  typeof import("../../src/components/management/BatchHistory.tsx");
const { batchWatchReducer, canLeaveWatch, canReadBatchWatch, settleBatchWatch } = await vite.ssrLoadModule("/src/components/management/BatchWatch.tsx") as
  typeof import("../../src/components/management/BatchWatch.tsx");

const item: BatchHistoryItem = {
  operationId: "d837fafd-7638-4893-a141-28a57b518275",
  startedAt: "2026-12-27T00:00:00.000Z",
  targetCount: 1,
  snapshotHash: "a".repeat(64),
};
const otherId = "d837fafd-7638-4893-a141-28a57b518276";
const scopeRevision = "scope-1";
const props = {
  scopeRevision, pending: false, unconfirmedId: null, resultId: "result",
  onAccessError: () => assert.fail(), onDiscard: () => assert.fail(), onOpen: () => assert.fail(),
};

test("history is hidden without the extension and makes no requests while closed", () => {
  assert.equal(renderToStaticMarkup(createElement(BatchHistory, { ...props, inventory: {} })), "");
  const html = renderToStaticMarkup(createElement(BatchHistory, {
    ...props, inventory: { listWatchBatches: async () => assert.fail("closed history fetched") },
  }));
  assert.match(html, /data-testid="batch-history-toggle" aria-expanded="false"/);
  assert.doesNotMatch(html, /data-testid="batch-history-device"/);
  assert.doesNotMatch(html, /data-testid="batch-history-state"/);
});

test("history rows identify the task and disable other recovery IDs and unavailable pages", () => {
  const page: BatchHistoryPage = { scopeRevision, total: 21, items: [item, { ...item, operationId: otherId }], nextCursor: null };
  const html = renderToStaticMarkup(createElement(BatchHistoryRows, {
    ...props, page, pageNumber: 2, unconfirmedId: item.operationId,
    onPrevious: () => assert.fail(), onNext: () => assert.fail(),
  }));
  assert.equal(html.match(/data-testid="batch-history-row"/g)?.length, 2);
  assert.ok(html.includes(`<time dateTime="${item.startedAt}">`));
  assert.match(html, /<dt>대상<\/dt><dd>1대<\/dd>/);
  assert.ok(html.includes(`aria-label="${item.operationId} 결과 보기">결과 보기`));
  assert.ok(html.includes(`aria-label="${otherId} 결과 보기" disabled=""`));
  assert.match(html, /data-testid="batch-history-prev">이전/);
  assert.match(html, /data-testid="batch-history-next" disabled="">다음/);
});

test("history accepts a 20+1 boundary and rejects stale scope or recycled cursors", () => {
  const items = Array.from({ length: 20 }, (_, index) => ({
    ...item, operationId: `d837fafd-7638-4893-a141-${String(index).padStart(12, "0")}`,
  }));
  const cursor = `data.${"a".repeat(43)}`;
  const first = { ok: true, data: { scopeRevision, total: 21, items, nextCursor: cursor } } as const;
  const last = { ok: true, data: { scopeRevision, total: 21, items: [item], nextCursor: null } } as const;
  assert.equal(settleBatchHistory(first, scopeRevision, [null], props.onAccessError), first);
  assert.equal(settleBatchHistory(last, scopeRevision, [null, cursor], props.onAccessError), last);
  const filtered = { ...last, data: { ...last.data, state: "attention" as const } };
  assert.equal(settleBatchHistory(filtered, scopeRevision, [null, cursor], props.onAccessError, "attention"), filtered);
  assert.equal(settleBatchHistory(filtered, scopeRevision, [null, cursor], props.onAccessError, "busy").ok, false);
  assert.equal(settleBatchHistory(filtered, scopeRevision, [null, cursor], props.onAccessError).ok, false);
  assert.equal(settleBatchHistory(last, scopeRevision, [null, cursor], props.onAccessError, "attention").ok, false);
  assert.equal(settleBatchHistory(last, "scope-2", [null, cursor], props.onAccessError).ok, false);
  const recycled = { ...first, data: { ...first.data, total: 41 } };
  assert.equal(settleBatchHistory(recycled, scopeRevision, [null, cursor], props.onAccessError).ok, false);
  const expired = { ok: false, error: { status: 400, code: "cursor-expired" } } as const;
  assert.equal(settleBatchHistory(expired, scopeRevision, [null, cursor], props.onAccessError), expired);
});

test("reopening the same result from history clears all filters while direct reread preserves them", () => {
  const page: BatchWatchPage = {
    operationId: item.operationId, startedAt: item.startedAt, snapshotHash: item.snapshotHash, scopeRevision,
    items: [{ id: "device-1", generation: 1, state: "busy", watchId: null, finishedAt: null, sequence: null }],
  };
  const opening = batchWatchReducer(undefined, { type: "begin", historyId: item.operationId });
  const loaded = batchWatchReducer(opening, { type: "success", page });
  const filters = { state: "expired", query: "device-2", attentionOnly: true } as const;
  const filtered = batchWatchReducer(loaded, { type: "filter", filters });
  assert.deepEqual(batchWatchReducer(filtered, { type: "begin" }).filters, filters);
  const reopening = batchWatchReducer(filtered, { type: "begin", historyId: item.operationId });
  const reopened = batchWatchReducer(reopening, { type: "success", page });
  assert.deepEqual(reopened.filters, { state: "all", query: "", attentionOnly: false });
  assert.equal(reopened.page, page);
});

test("history forwards access errors to the originating callback", () => {
  const reported: number[] = [];
  for (const error of [
    { status: 401, code: "unauthenticated" }, { status: 403, code: "forbidden" },
  ] as const) {
    settleBatchHistory({ ok: false, error }, scopeRevision, [null], failure => reported.push(failure.status));
  }
  assert.deepEqual(reported, [401, 403]);
});

test("adapter rejection of a changed snapshot invalidates history and keeps the unresolved ID", () => {
  const request = { operationId: item.operationId, scopeRevision, start: false, summary: item, signal: new AbortController().signal };
  const unavailable = { ok: false, error: { status: 503, code: "unavailable" } } as const;
  const started = batchWatchReducer(undefined, { type: "begin", startId: item.operationId });
  const lost = batchWatchReducer(started, { type: "failure", start: true, status: 503 });
  const reading = batchWatchReducer(lost, { type: "begin", historyId: item.operationId });
  let invalidations = 0;
  const invalidate = () => { invalidations++; };
  const action = settleBatchWatch(unavailable, request, props.onAccessError, invalidate);
  assert.ok(action);
  assert.equal(invalidations, 1);
  const failed = batchWatchReducer(reading, action);
  assert.equal(failed.error, 503);
  assert.equal(failed.unconfirmedId, item.operationId);
  assert.equal(canLeaveWatch(failed), false);

  const aborted = { ...request, signal: AbortSignal.abort() };
  assert.equal(settleBatchWatch(unavailable, aborted, props.onAccessError, invalidate), null);
  const error = { status: 403, code: "forbidden" } as const;
  const reported: number[] = [];
  const auth = settleBatchWatch({ ok: false, error }, request, failure => reported.push(failure.status), invalidate);
  assert.deepEqual(auth, { type: "reset" });
  assert.deepEqual(reported, [403]);
  assert.equal(invalidations, 1);
});

test("only the unresolved ID may be read and history compares every immutable detail field", () => {
  assert.equal(canReadBatchWatch(otherId, item.operationId), false);
  assert.equal(canReadBatchWatch(item.operationId, item.operationId), true);
  assert.equal(canReadBatchWatch(otherId, null), true);
  const request = { ...item, scopeRevision, start: false, summary: item, signal: new AbortController().signal };
  const page: BatchWatchPage = {
    operationId: item.operationId, startedAt: item.startedAt, snapshotHash: item.snapshotHash, scopeRevision,
    items: [{ id: "device-1", generation: 1, state: "busy", watchId: null, finishedAt: null, sequence: null }],
  };
  const unresolved = batchWatchReducer(undefined, { type: "begin", startId: item.operationId });
  const lost = batchWatchReducer(unresolved, { type: "failure", start: true, status: 503 });
  const reading = batchWatchReducer(lost, { type: "begin", historyId: item.operationId });
  for (const conflicting of [
    { ...page, scopeRevision: "scope-2" }, { ...page, operationId: otherId },
    { ...page, startedAt: "2026-12-28T00:00:00.000Z" }, { ...page, items: [] },
    { ...page, snapshotHash: "b".repeat(64) },
  ]) {
    const action = settleBatchWatch({ ok: true, data: conflicting }, request, props.onAccessError);
    assert.ok(action);
    const rejected = batchWatchReducer(reading, action);
    assert.equal(rejected.page, null);
    assert.equal(rejected.unconfirmedId, item.operationId);
    assert.equal(canLeaveWatch(rejected), false);
  }
  const missing = { ok: false, error: { status: 404, code: "not-found" } } as const;
  const failed = settleBatchWatch(missing, request, props.onAccessError);
  assert.ok(failed);
  const release = batchWatchReducer(reading, failed);
  assert.equal(release.unconfirmedId, item.operationId);
  assert.equal(canLeaveWatch(release), true);
  assert.equal(batchWatchReducer(release, { type: "leave" }).unconfirmedId, null);
  const success = settleBatchWatch({ ok: true, data: page }, request, props.onAccessError);
  assert.ok(success);
  assert.equal(batchWatchReducer(reading, success).unconfirmedId, null);
  assert.equal(settleBatchWatch({ ok: true, data: page }, { ...request, signal: AbortSignal.abort() }, props.onAccessError), null);
});
