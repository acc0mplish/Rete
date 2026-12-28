import assert from "node:assert/strict";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer } from "vite";
import type { BatchWatchPage } from "../../src/components/management/contracts.ts";
import type { CurrentStatus } from "../../src/components/management/followUpStatus.ts";

const vite = await createServer({
  root: fileURLToPath(new URL("../..", import.meta.url)),
  configFile: false,
  optimizeDeps: { noDiscovery: true, include: [] },
  plugins: [react()],
  server: { middlewareMode: true, ws: false, watch: null },
  appType: "custom",
});
after(() => vite.close());

const { BatchWatchResults } = await vite.ssrLoadModule("/src/components/management/BatchWatch.tsx") as
  typeof import("../../src/components/management/BatchWatch.tsx");
const { CurrentStatusFilter } = await vite.ssrLoadModule("/src/components/management/BatchFollowUp.tsx") as
  typeof import("../../src/components/management/BatchFollowUp.tsx");

const startedAt = "2026-12-27T00:00:00.000Z";
const asOf = "2026-12-27T00:15:00.000Z";
const ordinary: BatchWatchPage = {
  operationId: "d837fafd-7638-4893-a141-28a57b518275",
  scopeRevision: "scope-1",
  startedAt,
  snapshotHash: "a".repeat(64),
  items: [
    { id: "normal-device", generation: 1, state: "received", watchId: "abc3fafd-7638-4893-a141-28a57b518275", finishedAt: startedAt, sequence: 42 },
    { id: "outage-device", generation: 1, state: "expired", watchId: "b6b88a61-8f1b-4a82-86ad-7450e8439c16", finishedAt: asOf, sequence: null },
    { id: "never-device", generation: 1, state: "expired", watchId: "cb475683-62a2-4ef0-a88a-ded18d212972", finishedAt: asOf, sequence: null },
  ],
};
const followUp = [
  { id: "normal-device", status: "normal", lastReportAt: startedAt, lastSequence: 42 },
  { id: "outage-device", status: "outage", lastReportAt: startedAt, lastSequence: 17 },
  { id: "never-device", status: "never-reported", lastReportAt: null, lastSequence: null },
] as const satisfies NonNullable<BatchWatchPage["followUp"]>;
const selected: BatchWatchPage = { ...ordinary, asOf, followUp };
const render = (page: BatchWatchPage) => renderToStaticMarkup(createElement(BatchWatchResults, { page }));

const options = [
  ["all", "전체", 3],
  ["normal", "보고 정상", 1],
  ["delayed", "보고 지연", 0],
  ["long-unreported", "장기 미보고", 0],
  ["never-reported", "최초 미보고", 1],
  ["pending", "판정 보류", 0],
  ["suspended", "보고 정지", 0],
  ["outage", "수집 장애", 1],
] as const;

function assertStatusOptions(html: string, selection: CurrentStatus | "all", empty = false) {
  const select = html.match(/<select\b[^>]*data-testid="batch-current-status"[^>]*>(.*?)<\/select>/)?.[1];
  assert.ok(select, "current report status select is visible");
  assert.equal([...select.matchAll(/<option\b/g)].length, options.length);
  for (const [value, label, count] of options) {
    const chosen = value === selection ? ' selected=""' : "";
    assert.match(select, new RegExp(
      `<option value="${value}"${chosen}>${label}[^<0-9]*${empty ? 0 : count}대[^<]*</option>`,
    ));
  }
}

test("current report filter retains the full denominator and zero-count options when a status is selected", () => {
  const counts = new Map<CurrentStatus, number>();
  for (const [value, , count] of options) {
    if (value !== "all") counts.set(value, count);
  }
  const html = renderToStaticMarkup(createElement(CurrentStatusFilter, {
    counts, value: "outage", onChange: () => assert.fail("SSR changed the current report filter"),
  }));
  assert.match(html, /현재 보고 상태/);
  assertStatusOptions(html, "outage");
});

test("batch results distinguish a site collection outage from an individual missing report", () => {
  const html = render(selected);
  assertStatusOptions(html, "all");
  assert.match(html, /data-testid="batch-follow-up-summary"/);
  assert.match(html, /결과 3대 \/ 전체 3대/);
  const rows = [...html.matchAll(/<li\b[^>]*data-testid="batch-watch-row"[^>]*>(.*?)<\/li>/g)]
    .map(([, row]) => row);
  assert.equal(rows.length, 3);
  const [normal, outage, never] = rows;
  assert.match(normal, /normal-device.*원작업 상태<\/dt><dd>수신 확인.*현재 보고 상태<\/dt><dd>보고 정상/);
  assert.match(outage, /outage-device.*원작업 상태<\/dt><dd>만료됨.*안내<\/dt><dd>[^<]*사업장.*현재 보고 상태<\/dt><dd>수집 장애/);
  assert.match(outage, /마지막 수신 순번<\/dt><dd>17<\/dd>/);
  assert.match(outage, /과거 기록/);
  assert.match(never, /never-device.*원작업 상태<\/dt><dd>만료됨.*현재 보고 상태<\/dt><dd>최초 미보고/);

  const advice = (row: string) => {
    const match = row.match(/data-testid="batch-current-advice"[^>]*>([^<]+)/);
    assert.ok(match, "current report advice is visible");
    return match[1];
  };
  assert.match(advice(normal), /수신/);
  assert.match(advice(outage), /사업장.*수집/);
  assert.match(advice(outage), /개별.*단정/);
  assert.match(advice(never), /개별.*보고/);
  assert.doesNotMatch(advice(never), /사업장.*수집/);
});

const timingOptions = [
  ["later", "종료 후 수신"],
  ["earlier", "종료 시점 또는 이전 수신"],
  ["missing", "수신 기록 없음"],
  ["held", "대조 보류"],
  ["other", "대상 아님"],
] as const;

function assertTimingOptions(html: string, count: number) {
  const select = html.match(/<select\b[^>]*data-testid="batch-timing-filter"[^>]*>(.*?)<\/select>/)?.[1];
  assert.ok(select, "receipt timing select is visible");
  assert.equal([...select.matchAll(/<option\b/g)].length, timingOptions.length + 1);
  assert.match(select, new RegExp(`<option value="all" selected="">전체[^<0-9]*${count * timingOptions.length}대[^<]*</option>`));
  for (const [value, label] of timingOptions) {
    assert.match(select, new RegExp(`<option value="${value}">${label}[^<0-9]*${count}대[^<]*</option>`));
  }
}

test("batch results display receipt timing independently of the original outcome", () => {
  const html = render({
    ...selected,
    items: [
      ...ordinary.items,
      { id: "later-device", generation: 1, state: "cancelled", watchId: null, finishedAt: startedAt, sequence: null },
      { id: "earlier-device", generation: 1, state: "interrupted", watchId: null, finishedAt: asOf, sequence: null },
    ],
    followUp: [
      ...followUp,
      { id: "later-device", status: "normal", lastReportAt: asOf, lastSequence: 1 },
      { id: "earlier-device", status: "normal", lastReportAt: asOf, lastSequence: 2 },
    ],
  });

  assertTimingOptions(html, 1);
  assert.match(html, /결과 5대 \/ 전체 5대/);
  const rows = [...html.matchAll(/<li\b[^>]*data-testid="batch-watch-row"[^>]*>(.*?)<\/li>/g)]
    .map(([, row]) => row);
  const expectedRows = [
    ["normal-device", "수신 확인", "대상 아님"],
    ["outage-device", "만료됨", "대조 보류"],
    ["never-device", "만료됨", "수신 기록 없음"],
    ["later-device", "취소됨", "종료 후 수신"],
    ["earlier-device", "중단됨", "종료 시점 또는 이전 수신"],
  ];
  assert.equal(rows.length, expectedRows.length);
  for (const [index, [id, original, timing]] of expectedRows.entries()) {
    assert.match(rows[index], new RegExp(`<code>${id}</code>.*원작업 상태</dt><dd>${original}</dd>`));
    assert.match(rows[index], new RegExp(`미완료 종료 시각 대조</dt><dd[^>]*data-testid="batch-timing-row"[^>]*>${timing}</dd>`));
  }
  const guidance = html.replace(/<[^>]*>/g, " ");
  assert.match(guidance, /만료[^.!?]*중단[^.!?]*취소/);
  assert.match(guidance, /수집 장애[^.!?]*보고 정지[^.!?]*보류/);
  assert.match(guidance, /성공[^.!?]*복구[^.!?]*(?:아닙니다|않습니다|없습니다)/);
});

test("an empty follow-up page shows zero devices in every option", () => {
  const html = render({ ...selected, items: [], followUp: [] });
  assertStatusOptions(html, "all", true);
  assertTimingOptions(html, 0);
  assert.match(html, /결과 0대 \/ 전체 0대/);
});

test("legacy responses without follow-up omit current status controls and advice", () => {
  for (const page of [ordinary, { ...ordinary, asOf }]) {
    const html = render(page);
    assert.match(html, /data-testid="batch-watch-summary"/);
    assert.match(html, /data-testid="batch-watch-row"/);
    assert.doesNotMatch(html, /batch-current-(status|advice)|batch-follow-up-(summary|row)|role="alert"/);
    assert.doesNotMatch(html, /batch-timing-(filter|row)|미완료 종료 시각 대조/);
  }
});

test("contradictory follow-up evidence displays a warning and suppresses batch results", () => {
  for (const page of [
    { ...ordinary, followUp },
    { ...selected, followUp: followUp.slice(0, 2) },
    { ...selected, followUp: [followUp[0], followUp[2], followUp[1]] },
  ]) {
    const html = render(page);
    assert.match(html, /role="alert"[^>]*>[^<]+/);
    assert.doesNotMatch(html, /batch-current-(status|advice)|batch-watch-(summary|row)|batch-follow-up-(summary|row)/);
    assert.doesNotMatch(html, /batch-timing-(filter|row)/);
  }
});
