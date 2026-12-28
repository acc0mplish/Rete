import assert from "node:assert/strict";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer } from "vite";
import type { BatchWatchPage, ReportWatchAttempt } from "../../src/components/management/contracts.ts";

const vite = await createServer({
  root: fileURLToPath(new URL("../..", import.meta.url)),
  configFile: false,
  plugins: [react()],
  server: { middlewareMode: true, ws: false, watch: null },
  appType: "custom",
});
after(() => vite.close());

const { BatchWatch, BatchWatchResults, batchWatchReducer, settleBatchWatch } =
  await vite.ssrLoadModule("/src/components/management/BatchWatch.tsx") as
    typeof import("../../src/components/management/BatchWatch.tsx");

const operationId = "d837fafd-7638-4893-a141-28a57b518275";
const startedAt = "2026-12-27T00:00:00.000Z";
const asOf = "2026-12-27T00:02:00.000Z";
const scopeRevision = "scope-1";
const attempt: ReportWatchAttempt = {
  attempt: 1, state: "received", sequence: 42, claimedAt: startedAt, startedAt,
  expiresAt: "2026-12-27T00:01:00.000Z",
};
const ordinary: BatchWatchPage = {
  operationId, scopeRevision, startedAt, snapshotHash: "a".repeat(64),
  items: [
    { id: "matched", generation: 1, state: "received", watchId: "00000000-0000-4000-8000-000000000001", finishedAt: "2026-12-27T00:00:30.000Z", sequence: 42 },
    { id: "unknown", generation: 1, state: "waiting", watchId: "00000000-0000-4000-8000-000000000002", finishedAt: null, sequence: null },
    { id: "ordinary", generation: 1, state: "received", watchId: "00000000-0000-4000-8000-000000000003", finishedAt: asOf, sequence: 43 },
    { id: "excluded", generation: 1, state: "busy", watchId: null, finishedAt: null, sequence: null },
  ],
};
const selected: BatchWatchPage = {
  ...ordinary, asOf,
  attempts: ordinary.items.map(({ id, watchId }, index) => ({
    id, watchId, attempts: index === 0 ? [attempt] : index === 1 ? [{ ...attempt, state: "checking" }] : [],
  })),
};
const lookup = { operationId, scopeRevision, start: false, signal: new AbortController().signal };
const unexpectedAccessError = () => assert.fail("unexpected access error");

test("SSR keeps attempt lookup manual and renders per-device results only for selected pages", () => {
  const panel = renderToStaticMarkup(createElement(BatchWatch, {
    rows: [], scopeRevision, checking: false, checkingTargets: false,
    inventory: { async getWatchBatch() { return assert.fail("automatic lookup"); } },
    onAccessError: unexpectedAccessError,
  }));
  assert.match(panel, /type="button" data-testid="batch-watch-attempts" disabled="">설치본 시도 조회/);
  assert.equal(panel.match(/data-testid="batch-watch-id"/g)?.length, 1);
  assert.doesNotMatch(renderToStaticMarkup(createElement(BatchWatchResults, { page: ordinary })),
    /batch-attempts-summary|data-testid="watch-attempts"/);

  const html = renderToStaticMarkup(createElement(BatchWatchResults, { page: selected }));
  assert.match(html, /<dt>수신 확인<\/dt><dd>2대<\/dd>/);
  assert.match(html, /<dt>시도 발생 기기<\/dt><dd>2대<\/dd>/);
  for (const label of ["동일 순번 보고 수락", "결과 미확인", "시도 조회 제외"]) {
    assert.ok(html.includes(`<dt>${label}</dt><dd>1대</dd>`));
  }
  const rows = html.split('data-testid="batch-watch-row"').slice(1);
  assert.equal(rows.length, 4);
  assert.match(rows[0], /matched.*동일 순번 보고 수락됨/);
  assert.match(rows[1], /unknown.*결과 미확인/);
  assert.match(rows[2], /ordinary.*설치본 시도 없음/);
  assert.match(rows[3], /excluded.*설치본 시도 조회에서 제외됩니다/);
  assert.doesNotMatch(rows[3], /data-testid="watch-attempts"/);
});

test("attempt results clear on a new lookup, edit or discard and aborted responses cannot publish", () => {
  const result = { ok: true, data: selected } as const;
  const request = { ...lookup, includeAttempts: true };
  const action = settleBatchWatch(result, request, unexpectedAccessError);
  assert.ok(action);
  const loaded = batchWatchReducer(undefined, action);
  assert.equal(loaded.page, selected);
  assert.equal(batchWatchReducer(loaded, { type: "edit", input: operationId }).page, null);
  for (const type of ["begin", "discard", "discard-attempts", "detail-missing", "reset"] as const) {
    assert.equal(batchWatchReducer(loaded, { type }).page, null);
  }
  assert.equal(settleBatchWatch(result, { ...request, signal: AbortSignal.abort() }, unexpectedAccessError), null);
  const failure = { type: "failure", start: false, status: 503 };
  assert.deepEqual(settleBatchWatch(result, lookup, unexpectedAccessError), failure);
  assert.deepEqual(settleBatchWatch({ ok: true, data: ordinary }, request, unexpectedAccessError), failure);
});

test("attempt lookup failure keeps an unresolved start protected", () => {
  const pending = batchWatchReducer(undefined, { type: "begin", startId: operationId });
  const unresolved = batchWatchReducer(pending, { type: "failure", start: true, status: 503 });
  const failure = settleBatchWatch(undefined, { ...lookup, includeAttempts: true }, unexpectedAccessError);
  assert.ok(failure);
  const failed = batchWatchReducer(batchWatchReducer(unresolved, { type: "begin" }), failure);
  assert.equal(failed.unconfirmedId, operationId);
  assert.equal(failed.page, null);
  assert.equal(failed.pending, false);
});
