import assert from "node:assert/strict";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer } from "vite";
import type { BatchWatchPage } from "../../src/components/management/contracts.ts";

const vite = await createServer({
  root: fileURLToPath(new URL("../..", import.meta.url)),
  configFile: false,
  optimizeDeps: { noDiscovery: true, include: [] },
  plugins: [react()],
  server: { middlewareMode: true, ws: false, watch: null },
  appType: "custom",
});
after(() => vite.close());

const { RecheckBar } = await vite.ssrLoadModule("/src/components/management/BatchRecheck.tsx") as
  typeof import("../../src/components/management/BatchRecheck.tsx");

type ReportStatus = NonNullable<BatchWatchPage["followUp"]>[number]["status"];
const fieldLabels = {
  state: "원작업 상태",
  finishedAt: "원작업 종료 시각",
  sequence: "원작업 보고 순번",
  status: "현재 보고 상태",
  lastReportAt: "최근 보고 시각",
  lastSequence: "최근 보고 순번",
} as const;

type EvidenceRow = {
  readonly id: string;
  readonly changed: boolean;
  readonly beforeStatus: ReportStatus;
  readonly afterStatus: ReportStatus;
  readonly fields: readonly (keyof typeof fieldLabels)[];
};

const outage: EvidenceRow = {
  id: "fixture-01",
  changed: true,
  beforeStatus: "delayed",
  afterStatus: "outage",
  fields: ["state", "finishedAt", "sequence", "status", "lastReportAt", "lastSequence"],
};
const unreported: EvidenceRow = {
  id: "fixture-02",
  changed: false,
  beforeStatus: "never-reported",
  afterStatus: "never-reported",
  fields: [],
};
const laterReport: EvidenceRow = {
  id: "fixture-03",
  changed: true,
  beforeStatus: "long-unreported",
  afterStatus: "normal",
  fields: ["status", "lastReportAt", "lastSequence"],
};

function render(results: readonly EvidenceRow[] | null, count = results?.length ?? 0) {
  return renderToStaticMarkup(createElement(RecheckBar, {
    count,
    results,
    asOf: "2026-12-29T01:00:00.000Z",
    onCheck: () => assert.fail("SSR must not trigger a recheck"),
  }));
}

function visibleText(html: string) {
  return html.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim();
}

function resultText(html: string, expectedSummary: string) {
  const region = html.match(/<[^<>]+\bdata-testid="batch-recheck-results"[^<>]*>/);
  assert.ok(region, "recheck results region is present");
  assert.match(region[0], /\brole="status"/);
  const body = html.slice((region.index ?? 0) + region[0].length);
  const summary = body.match(/<([a-z][\w-]*)\b[^>]*data-testid="batch-recheck-summary"[^>]*>(.*?)<\/\1>/);
  assert.ok(summary, "recheck summary is present in the results region");
  const summaryText = visibleText(summary[2]);
  assert.ok(summaryText.includes(expectedSummary), summaryText);
  return visibleText(body);
}

function itemTexts(html: string) {
  return html.split(/<li\b[^>]*data-testid="batch-recheck-item"[^>]*>/).slice(1).map(visibleText);
}

function shownFields(text: string) {
  return text.match(new RegExp(Object.values(fieldLabels).join("|"), "g")) ?? [];
}

test("recheck shows ordered change reasons, localized statuses and guidance for the affected row", () => {
  const html = render([outage, unreported, laterReport]);
  const text = resultText(html, "선택 3대 · 근거 변경 2대 · 근거 동일 1대");
  assert.match(text, /선택 묶음 재시도 보류/);
  assert.doesNotMatch(html, /\b(?:delayed|outage|never-reported|long-unreported|normal)\b/);
  assert.doesNotMatch(text, /\b(?:state|finishedAt|sequence|status|lastReportAt|lastSequence)\b/);
  assert.doesNotMatch(text, /(?:기기|장치)\s*(?:복구됐습니다|복구되었습니다)|(?:원격\s*)?작업\s*(?:성공했습니다|성공하였습니다)/);

  const items = itemTexts(html);
  assert.equal(items.length, 3);
  const [outageText, unreportedText, laterText] = items;
  assert.match(outageText, /fixture-01.*근거 변경.*이전 보고 지연 → 현재 수집 장애/);
  assert.match(outageText, /변경 항목/);
  assert.deepEqual(shownFields(outageText), Object.values(fieldLabels));
  assert.match(outageText, /사업장 수집 경로 먼저 확인/);

  assert.match(unreportedText, /fixture-02.*근거 동일.*이전 최초 미보고 → 현재 최초 미보고/);
  assert.doesNotMatch(unreportedText, /변경 항목|사업장 수집 경로 먼저 확인/);
  assert.deepEqual(shownFields(unreportedText), []);

  assert.match(laterText, /fixture-03.*근거 변경.*이전 장기 미보고 → 현재 보고 정상/);
  assert.match(laterText, /변경 항목/);
  assert.deepEqual(shownFields(laterText), [fieldLabels.status, fieldLabels.lastReportAt, fieldLabels.lastSequence]);
  assert.doesNotMatch(laterText, /사업장 수집 경로 먼저 확인/);
});

test("recheck summarizes and renders all twenty selected devices", () => {
  const rows = Array.from({ length: 20 }, (_, index) => ({
    ...(index < 7 ? laterReport : unreported),
    id: `selected-${index + 1}-device`,
  }));
  const html = render(rows);
  const text = resultText(html, "선택 20대 · 근거 변경 7대 · 근거 동일 13대");
  assert.match(text, /선택 묶음 재시도 보류/);
  const items = itemTexts(html);
  assert.equal(items.length, rows.length);
  for (const [index, row] of rows.entries()) {
    assert.ok(items[index].includes(row.id), items[index]);
    assert.match(items[index], row.changed ? /근거 변경/ : /근거 동일/);
  }
});

test("unchanged evidence has no retry hold", () => {
  const text = resultText(render([unreported]), "선택 1대 · 근거 변경 0대 · 근거 동일 1대");
  assert.doesNotMatch(text, /선택 묶음 재시도 보류|변경 항목/);
});

test("selection before recheck has no result announcements", () => {
  for (const count of [0, 2]) {
    const html = render(null, count);
    assert.match(visibleText(html), new RegExp(`선택한 기기 ${count}대 재대조`));
    assert.doesNotMatch(html, /role="status"|batch-recheck-(?:results|summary|item)|선택 묶음 재시도 보류/);
  }
});
