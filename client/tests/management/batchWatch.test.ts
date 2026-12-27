import assert from "node:assert/strict";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer } from "vite";
import type { BatchWatchPage, Inventory } from "../../src/components/management/contracts.ts";
import { watchAdvice } from "../../src/components/management/batchTriage.ts";

const vite = await createServer({
  root: fileURLToPath(new URL("../..", import.meta.url)),
  configFile: false,
  plugins: [react()],
  server: { middlewareMode: true, ws: false, watch: null },
  appType: "custom",
});
after(() => vite.close());

const { BatchWatch, BatchWatchResults, batchWatchTargets, batchWatchReducer, canLeaveWatch, settleBatchWatch } = await vite.ssrLoadModule("/src/components/management/BatchWatch.tsx") as
  typeof import("../../src/components/management/BatchWatch.tsx");

test("batch targets capture 1–100 selected rows in order and require edit versions", () => {
  const rows = Array.from({ length: 101 }, (_, index) => ({ id: `device-${index}`, editVersion: "a".repeat(64), extra: true }));
  assert.equal(batchWatchTargets([]), null);
  assert.equal(batchWatchTargets(rows), null);
  assert.equal(batchWatchTargets([{ id: "local" }]), null);
  const selected = rows.slice(1).reverse();
  const targets = batchWatchTargets(selected);
  selected.reverse();
  assert.deepEqual(targets, rows.slice(1).reverse().map(({ id, editVersion }) => ({ id, editVersion })));
  assert.deepEqual(batchWatchTargets(rows.slice(0, 1)), [{ id: rows[0].id, editVersion: rows[0].editVersion }]);
});

test("the panel starts collapsed with no API calls and offers manual lookup without selection", () => {
  let requests = 0;
  const unavailable = async () => {
    requests++;
    return { ok: false, error: { status: 503, code: "unavailable" } } as const;
  };
  const inventory: Pick<Inventory, "startWatchBatch" | "getWatchBatch"> = {
    startWatchBatch: unavailable, getWatchBatch: unavailable,
  };
  const html = renderToStaticMarkup(createElement(BatchWatch, {
    rows: [], inventory, scopeRevision: "scope-1", checking: false, checkingTargets: false, onAccessError() {},
  }));

  assert.equal(requests, 0);
  const content = html.match(/data-testid="batch-watch-toggle" aria-expanded="false" aria-controls="([^"]+)"/)?.[1];
  assert.ok(content);
  assert.ok(html.includes(`id="${content}" class="rm-batch-watch-content" hidden=""`));
  assert.match(html, /선택 0대.*15분 동안/);
  assert.match(html, /data-testid="batch-watch-start" disabled=""/);
  assert.match(html, /<input data-testid="batch-watch-id"/);
  assert.match(html, /type="submit" data-testid="batch-watch-read" disabled=""/);
});

test("the result displays saved identities, all filter states, counts, timestamps and sequence", () => {
  const finishedAt = "2026-12-27T00:00:01.000Z";
  const page: BatchWatchPage = {
    scopeRevision: "scope-1",
    operationId: "d837fafd-7638-4893-a141-28a57b518275",
    startedAt: "2026-12-27T00:00:00.000Z",
    snapshotHash: "a".repeat(64),
    items: [
      { id: "saved-received", generation: 2, state: "received",
        watchId: "d837fafd-7638-4893-a141-28a57b518276", finishedAt, sequence: 42 },
      { id: "saved-busy", generation: 3, state: "busy", watchId: null, finishedAt: null, sequence: null },
    ],
  };
  const html = renderToStaticMarkup(createElement(BatchWatchResults, { page }));
  assert.match(html, /data-testid="batch-watch-summary"/);
  assert.ok(html.includes(page.operationId));
  assert.ok(html.includes(page.snapshotHash));
  assert.match(html, /<dt>대상<\/dt><dd>2대<\/dd>/);
  assert.match(html, /<dt>대기 중<\/dt><dd>0대<\/dd>/);
  assert.match(html, /<dt>수신 확인<\/dt><dd>1대<\/dd>/);
  assert.match(html, /data-testid="batch-watch-filter"/);
  for (const value of ["all", "suspended", "busy", "waiting", "received", "cancelled", "expired", "interrupted"]) {
    assert.ok(html.includes(`value="${value}"`));
  }
  assert.equal(html.match(/data-testid="batch-watch-row"/g)?.length, 2);
  assert.match(html, /saved-received.*<dt>세대<\/dt><dd>2<\/dd>.*dateTime="2026-12-27T00:00:01\.000Z".*<dt>수신 순번<\/dt><dd>42<\/dd>.*saved-busy/);
  assert.match(html, /<input type="search" data-testid="batch-watch-search"/);
  assert.match(html, /<input type="checkbox" data-testid="batch-watch-attention"/);
  assert.match(html, /<button type="button" data-testid="batch-watch-clear"/);
  assert.doesNotMatch(html, /<form\b/);
  assert.ok(html.includes("<p role=\"status\">결과 2대 / 전체 2대</p>"));
  assert.ok(html.includes("후속 점검 대상은 보고 정지, 기존 확인 진행 중, 만료, 중단, 취소 상태입니다."));
  assert.ok(html.includes(`<dt>개별 확인 작업 ID</dt><dd><code>${page.items[0].watchId}</code></dd>`));
  assert.ok(html.includes("<dt>개별 확인 작업 ID</dt><dd>미생성</dd>"));
  for (const item of page.items) assert.ok(html.includes(`<dt>안내</dt><dd>${watchAdvice(item.state)}</dd>`));

  const empty = renderToStaticMarkup(createElement(BatchWatchResults, { page: { ...page, items: [] } }));
  assert.match(empty, /결과 0대 \/ 전체 0대.*선택한 필터에 맞는 기기가 없습니다/);
  assert.doesNotMatch(empty, /data-testid="batch-watch-row"/);
});

const operationId = "d837fafd-7638-4893-a141-28a57b518275";
const otherId = "d837fafd-7638-4893-a141-28a57b518276";
const lookup = { operationId, scopeRevision: "scope-1", start: false, signal: new AbortController().signal };
const missing = { ok: false, error: { status: 404, code: "not-found" } } as const;

test("late auth errors reach the originating session callback even after abort, without publishing state", () => {
  const reported: number[] = [];
  const request = { ...lookup, signal: AbortSignal.abort() };
  for (const error of [
    { status: 401, code: "unauthenticated" }, { status: 403, code: "forbidden" },
  ] as const) {
    assert.equal(settleBatchWatch({ ok: false, error }, request, e => reported.push(e.status)), null);
  }
  assert.equal(settleBatchWatch(missing, request, e => reported.push(e.status)), null);
  assert.deepEqual(reported, [401, 403]);
});

test("lost POST requires an explicit matching GET 404 and separate release before a new start", () => {
  const start = batchWatchReducer(undefined, { type: "begin", startId: operationId });
  const lost = settleBatchWatch(undefined, { ...lookup, start: true }, () => assert.fail());
  assert.ok(lost);
  const unresolved = batchWatchReducer(start, lost);
  assert.equal(unresolved.unconfirmedId, operationId);
  assert.equal(unresolved.pending, false);
  assert.equal(batchWatchReducer(unresolved, { type: "leave" }), unresolved);

  for (const input of [otherId, operationId]) {
    const edited = batchWatchReducer(unresolved, { type: "edit", input });
    const reading = batchWatchReducer(edited, { type: "begin" });
    const request = { ...lookup, operationId: input };
    const unavailable = settleBatchWatch(undefined, request, () => assert.fail());
    assert.ok(unavailable);
    assert.equal(canLeaveWatch(batchWatchReducer(reading, unavailable)), false);
    const action = settleBatchWatch(missing, request, () => assert.fail());
    assert.ok(action);
    const failed = batchWatchReducer(reading, action);
    assert.equal(failed.unconfirmedId, operationId);
    assert.equal(canLeaveWatch(failed), input === operationId);
    assert.equal(canLeaveWatch(batchWatchReducer(failed, { type: "edit", input: operationId })), false);
    const next = batchWatchReducer(failed, { type: "leave" });
    assert.equal(next.unconfirmedId, input === operationId ? null : operationId);
    assert.equal(next.pending, false);
  }
});

test("editing clears prior results and session reset clears both lookup and unresolved start", () => {
  const start = batchWatchReducer(undefined, { type: "begin", startId: operationId });
  const lost = batchWatchReducer(start, { type: "failure", start: true, status: 503 });
  const edited = batchWatchReducer(lost, { type: "edit", input: otherId });
  const page: BatchWatchPage = {
    operationId: otherId, scopeRevision: lookup.scopeRevision, startedAt: "2026-12-27T00:00:00.000Z",
    snapshotHash: "b".repeat(64), items: [],
  };
  const action = settleBatchWatch({ ok: true, data: page }, { ...lookup, operationId: otherId }, () => assert.fail());
  assert.ok(action);
  const loaded = batchWatchReducer(batchWatchReducer(edited, { type: "begin" }), action);
  assert.equal(loaded.page, page);
  assert.equal(loaded.unconfirmedId, operationId);
  assert.equal(batchWatchReducer(loaded, { type: "edit", input: operationId }).page, null);
  assert.deepEqual(batchWatchReducer(loaded, { type: "reset" }), {
    input: "", unconfirmedId: null, page: null, pending: false, error: null,
    filters: { state: "all", query: "", attentionOnly: false },
  });
});

test("results stay hidden during a requery while filters follow the operation and scope", () => {
  const page: BatchWatchPage = {
    operationId, scopeRevision: lookup.scopeRevision, startedAt: "2026-12-27T00:00:00.000Z",
    snapshotHash: "b".repeat(64), items: [],
  };
  const lookupState = batchWatchReducer(undefined, { type: "edit", input: operationId });
  const loaded = batchWatchReducer(lookupState, { type: "success", page });
  const filters = { state: "expired", query: "device-42", attentionOnly: true } as const;
  const filtered = batchWatchReducer(loaded, { type: "filter", filters });
  const pending = batchWatchReducer(filtered, { type: "begin" });
  assert.equal(pending.page, null);
  assert.equal(pending.pending, true);
  assert.deepEqual(pending.filters, filters);
  assert.deepEqual(batchWatchReducer(pending, { type: "success", page }).filters, filters);

  const defaults = { state: "all", query: "", attentionOnly: false };
  assert.deepEqual(batchWatchReducer(filtered, { type: "edit", input: ` ${operationId} ` }).filters, filters);
  assert.deepEqual(batchWatchReducer(filtered, { type: "edit", input: otherId }).filters, defaults);
  assert.deepEqual(batchWatchReducer(filtered, { type: "begin", startId: otherId }).filters, defaults);
  assert.deepEqual(batchWatchReducer(filtered, { type: "reset" }).filters, defaults);
});
