import assert from "node:assert/strict";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer } from "vite";
import type { BatchWatchPage } from "../../src/components/management/contracts.ts";
import { filterWatchItems } from "../../src/components/management/batchTriage.ts";

const vite = await createServer({
  root: fileURLToPath(new URL("../..", import.meta.url)),
  configFile: false,
  optimizeDeps: { noDiscovery: true, include: [] },
  plugins: [react()],
  server: { middlewareMode: true, ws: false, watch: null },
  appType: "custom",
});
after(() => vite.close());

const { BatchWatch, BatchWatchResults, batchWatchReducer, settleBatchWatch } =
  await vite.ssrLoadModule("/src/components/management/BatchWatch.tsx") as
    typeof import("../../src/components/management/BatchWatch.tsx");

const operationId = "d837fafd-7638-4893-a141-28a57b518275";
const scopeRevision = "scope-1";
const startedAt = "2026-12-27T00:00:00.000Z";
const normalReportAt = "2026-12-27T00:14:00.000Z";
const asOf = "2026-12-27T00:15:00.000Z";
const reportedWatchId = "abc3fafd-7638-4893-a141-28a57b518275";
const ordinary: BatchWatchPage = {
  operationId, scopeRevision, startedAt, snapshotHash: "a".repeat(64),
  items: [
    { id: "reported", generation: 1, state: "received", watchId: reportedWatchId, finishedAt: startedAt, sequence: 42 },
    { id: "excluded", generation: 1, state: "busy", watchId: null, finishedAt: null, sequence: null },
    { id: "normal", generation: 1, state: "received", watchId: "b6b88a61-8f1b-4a82-86ad-7450e8439c16", finishedAt: normalReportAt, sequence: 25 },
    { id: "expired", generation: 1, state: "expired", watchId: "cb475683-62a2-4ef0-a88a-ded18d212972", finishedAt: asOf, sequence: null },
  ],
};
const followUp = [
  { id: "reported", status: "suspended", lastReportAt: asOf, lastSequence: 43 },
  { id: "excluded", status: "normal", lastReportAt: asOf, lastSequence: 30 },
  { id: "normal", status: "normal", lastReportAt: normalReportAt, lastSequence: 25 },
  { id: "expired", status: "outage", lastReportAt: null, lastSequence: null },
] as const satisfies NonNullable<BatchWatchPage["followUp"]>;
const selected: BatchWatchPage = { ...ordinary, asOf, followUp };
const attempts: BatchWatchPage = {
  ...ordinary, asOf, attempts: ordinary.items.map(({ id, watchId }) => ({ id, watchId, attempts: [] })),
};
const lookup = { operationId, scopeRevision, start: false, signal: new AbortController().signal };
const accessError = () => assert.fail("unexpected access error");
const render = (page: BatchWatchPage) => renderToStaticMarkup(createElement(BatchWatchResults, { page }));

test("SSR renders manual follow-up and separates original results from current report evidence", () => {
  const panel = renderToStaticMarkup(createElement(BatchWatch, {
    rows: [], scopeRevision, checking: false, checkingTargets: false,
    inventory: { async getWatchBatch() { return assert.fail("automatic lookup"); } },
    onAccessError: accessError,
  }));
  assert.match(panel, /type="button" data-testid="batch-watch-follow-up" disabled="">후속 점검/);
  const html = render(selected);
  assert.match(html, /data-testid="batch-follow-up-summary"/);
  assert.ok(html.toLowerCase().includes(`datetime="${asOf.toLowerCase()}"`));
  assert.match(html, /<dt>전체 후속 점검 대상<\/dt><dd>3대<\/dd>/);
  assert.equal(html.match(/data-testid="batch-follow-up-row"/g)?.length, ordinary.items.length);
  assert.match(html, /원작업 상태<\/dt><dd>수신 확인.*수신 순번<\/dt><dd>42.*현재 보고 상태<\/dt><dd>보고 정지.*마지막 수신 순번<\/dt><dd>43/);
  assert.match(html, /현재 보고 상태<\/dt><dd>수집 장애<\/dd><dt>마지막 수신 순번<\/dt><dd>—<\/dd><dt>마지막 수신 시각<\/dt><dd>—<\/dd>/);
  assert.doesNotMatch(html, /batch-attempts-summary/);
  assert.doesNotMatch(render(ordinary), /batch-follow-up-(summary|row)|현재 보고 상태가 정상 외/);
});

test("SSR groups the whole batch by original result and current report status", () => {
  const additionalId = "second-suspended-report";
  const items = [...ordinary.items, { ...ordinary.items[0], id: additionalId }];
  const page: BatchWatchPage = {
    ...selected, items, followUp: [...followUp, { ...followUp[0], id: additionalId }],
  };
  const html = render(page);
  const impactIndex = html.indexOf('data-testid="batch-impact"');
  const summaryIndex = html.indexOf('data-testid="batch-follow-up-summary"');
  assert.ok(summaryIndex >= 0 && impactIndex > summaryIndex, "impact follows the follow-up summary");
  const impact = html.slice(impactIndex);
  assert.match(impact, /원작업과 현재 보고 상태 대조/);
  assert.match(impact.replace(/<[^>]+>/g, " "), /전체 대상\s*5대/);
  assert.match(impact, /다른 필터는 유지/);
  assert.match(impact, /<button\b(?=[^>]*\bdata-testid="batch-impact-all")(?=[^>]*\baria-pressed="true")[^>]*>/);

  const pairs = [...impact.matchAll(/<button\b(?=[^>]*\bdata-testid="batch-impact-pair")([^>]*)>(.*?)<\/button>/g)];
  assert.deepEqual(pairs.map(([, , label]) => label.replace(/<[^>]+>/g, "").trim()), [
    "원작업 수신 확인 · 현재 보고 정지 · 2대",
    "원작업 기존 확인 진행 중 · 현재 보고 정상 · 1대",
    "원작업 수신 확인 · 현재 보고 정상 · 1대",
    "원작업 만료됨 · 현재 수집 장애 · 1대",
  ]);
  for (const [, attributes] of pairs) {
    assert.match(attributes, /\baria-pressed="false"/);
  }
});

test("SSR preserves the impact comparison in build and version follow-up views", () => {
  const builds = ordinary.items.map(({ id }) => ({ id, build: null }));
  const versions = followUp.map(({ id }) => ({
    id, baselineSequence: null, baseline: null, latest: null,
  }));
  for (const page of [{ ...selected, builds }, { ...selected, versions }]) {
    assert.match(render(page), /data-testid="batch-impact"/);
  }
});

test("SSR hides the comparison without valid follow-up evidence", () => {
  for (const page of [ordinary, attempts]) {
    assert.doesNotMatch(render(page), /data-testid="batch-impact(?:-pair|-all)?"/);
  }

  const invalidPages: Record<string, BatchWatchPage> = {
    "missing timestamp": { ...selected, asOf: undefined },
    "incomplete follow-up": { ...selected, followUp: followUp.slice(1) },
    "duplicate device": {
      ...selected,
      items: [ordinary.items[0], ordinary.items[0], ...ordinary.items.slice(2)],
      followUp: [followUp[0], followUp[0], ...followUp.slice(2)],
    },
    "out-of-order follow-up": { ...selected, followUp: [followUp[1], followUp[0], ...followUp.slice(2)] },
  };
  for (const [reason, page] of Object.entries(invalidPages)) {
    const html = render(page);
    assert.match(html, /role="alert"/, reason);
    assert.doesNotMatch(html, /data-testid="batch-impact(?:-pair|-all)?"/, reason);
  }
});

test("follow-up attention combines original and current status with state and ID filters", () => {
  const rows = new Map(followUp.map(row => [row.id, row]));
  const { items } = ordinary;
  assert.deepEqual(filterWatchItems(items, "all", "", true, rows), [items[0], items[1], items[3]]);
  assert.deepEqual(filterWatchItems(items, "all", "", true), [items[1], items[3]]);
  assert.deepEqual(filterWatchItems(items, "received", ` ${reportedWatchId.toUpperCase()} `, true, rows), [items[0]]);
  assert.deepEqual(filterWatchItems(items, "expired", reportedWatchId, true, rows), []);
  assert.deepEqual(filterWatchItems(items, "all", "", false, rows), items);
});

test("follow-up cannot publish stale or mismatched data and clears before returning to attempt mode", () => {
  const result = { ok: true, data: selected } as const;
  const request = { ...lookup, includeFollowUp: true };
  const action = settleBatchWatch(result, request, accessError);
  assert.ok(action);
  const loaded = batchWatchReducer(undefined, action);
  assert.equal(loaded.page, selected);
  for (const type of ["begin", "discard", "discard-attempts", "detail-missing", "reset"] as const) {
    assert.equal(batchWatchReducer(loaded, { type }).page, null);
  }
  assert.equal(batchWatchReducer(loaded, { type: "edit", input: "" }).page, null);
  assert.equal(settleBatchWatch(result, { ...request, signal: AbortSignal.abort() }, accessError), null);
  for (const invalid of [lookup, { ...lookup, includeAttempts: true }, { ...request, scopeRevision: "old" },
    { ...request, operationId: "other" }, { ...request, includeAttempts: true }]) {
    assert.deepEqual(settleBatchWatch(result, invalid, accessError), { type: "failure", start: false, status: 503 });
  }
  const attemptAction = settleBatchWatch({ ok: true, data: attempts }, { ...lookup, includeAttempts: true }, accessError);
  assert.ok(attemptAction);
  const switched = batchWatchReducer(batchWatchReducer(loaded, { type: "begin" }), attemptAction);
  assert.equal(switched.page, attempts);
  assert.match(render(attempts), /batch-attempts-summary/);
  assert.doesNotMatch(render(attempts), /batch-follow-up-(summary|row)|현재 보고 상태가 정상 외/);
});
