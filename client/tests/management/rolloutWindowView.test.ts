import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { createElement, type ComponentProps } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { AssetReadRow } from "../../src/components/management/assetBatchRead.ts";
import type { AssetRecord } from "../../src/components/management/contracts.ts";
import { createTestServer } from "../vite-test-cache.ts";

let vite: Awaited<ReturnType<typeof createTestServer>> | undefined;
let view: typeof import("../../src/components/management/RolloutWindow.tsx");

before(async () => {
  vite = await createTestServer({
    root: fileURLToPath(new URL("../../", import.meta.url)),
    configFile: false,
    appType: "custom",
    server: { middlewareMode: true, ws: false, watch: null },
    optimizeDeps: { noDiscovery: true, include: [] },
  });
  view = await vite.ssrLoadModule("/src/components/management/RolloutWindow.tsx") as typeof view;
});

after(async () => { await vite?.close(); });

const start = "2026-12-28T00:00:00.000Z";
const record = {
  kind: "active", siteId: "site", name: "asset", generation: 3, event: "registered",
  recordedAt: start, lastReportAt: start, suspended: false, collectionOutage: false,
  firstReceipt: { generation: 3, sequence: 1, receivedAt: start },
} satisfies AssetRecord;
const rows: readonly AssetReadRow[] = Array.from({ length: 100 }, (_, index) => ({
  id: `asset-${index}`, record, expected: index < 95 ? 3 : 4, asOf: start,
}));

function render(
  value: string,
  options: Pick<ComponentProps<typeof view.RolloutWindow>, "filter" | "onFilter"> = {},
): string {
  return renderToStaticMarkup(createElement(view.RolloutWindow, {
    rows, value, onChange: () => {}, ...options,
  }));
}

function visibleText(html: string): string {
  return html.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim();
}

test("summarizes 95 matching and five unconfirmed assets in the full batch", () => {
  const html = render(start, { filter: "review", onFilter: () => {} });
  assert.match(html, /data-testid="asset-batch-start"/);
  assert.match(html, /autocomplete="off"/i);
  assert.match(html, /data-testid="asset-batch-window-summary"/);
  const summary = visibleText(html);
  assert.match(summary, /전체 100\s*대/);
  assert.match(summary, /30분 이내 95\s*대/);
  assert.match(summary, /30분 초과 0\s*대/);
  assert.match(summary, /시작 전 등록 0\s*대/);
  assert.match(summary, /미확인 5\s*대/);
  assert.match(summary, /30분 이내 확인 제외 5\s*대/);
  assert.ok(summary.includes("2026-12-28T00:30:00.000Z"));
});

test("renders all time filter options and marks the selected option", () => {
  const html = render(start, { filter: "review", onFilter: () => {} });
  const select = html.match(/<select\b[^>]*data-testid="asset-batch-window-filter"[^>]*>(.*?)<\/select>/s);
  assert.ok(select);
  const options = [...select[1].matchAll(/<option\b([^>]*)>(.*?)<\/option>/gs)];
  assert.deepEqual(options.map(([, attributes]) => attributes.match(/\bvalue="([^"]+)"/)?.[1]), [
    "all", "review", "within", "late", "before", "unknown",
  ]);
  assert.deepEqual(options.map(([, , label]) => visibleText(label)), [
    "전체", "30분 이내 확인 제외", "30분 이내", "30분 초과", "시작 전 등록", "미확인",
  ]);
  assert.deepEqual(options.filter(([, attributes]) => /\sselected(?:=|\s|$)/.test(attributes))
    .map(([, , label]) => visibleText(label)), ["30분 이내 확인 제외"]);
  assert.match(visibleText(html), /근거 부족[^.!?]*실패[^.!?]*(?:아니|않|없)/);
});

test("omits the time filter without a valid start and a callback", () => {
  for (const html of [
    render(start, { filter: "review" }),
    render("", { onFilter: () => {} }),
    render("invalid", { onFilter: () => {} }),
  ]) {
    assert.doesNotMatch(html, /data-testid="asset-batch-window-filter"/);
  }
});

test("shows an error for noncanonical input and withholds counts for blank or invalid input", () => {
  const empty = render("");
  const invalid = render("2026-12-28T00:00:00.000+00:00");
  for (const html of [empty, invalid]) {
    assert.doesNotMatch(html, /data-testid="asset-batch-window-summary"/);
  }
  assert.doesNotMatch(empty, /aria-invalid="true"/);
  assert.match(invalid, /aria-invalid="true"/);
  assert.match(visibleText(invalid), /UTC 형식으로 입력하세요/);
});

test("links the end-year overflow error to the start input", () => {
  const html = render("9999-12-31T23:30:00.000Z", { onFilter: () => {} });
  const input = html.match(/<input\b[^>]*data-testid="asset-batch-start"[^>]*>/)?.[0];
  const error = html.match(/<p id="([^"]+)">종료 시각이 9999년을 넘습니다\.<\/p>/);
  assert.ok(input);
  assert.ok(error);
  assert.match(input, /aria-invalid="true"/);
  const describedBy = input.match(/aria-describedby="([^"]+)"/)?.[1].split(/\s+/) ?? [];
  assert.ok(describedBy.includes(error[1]));
  assert.ok(describedBy.some(id => id !== error[1] && html.includes(`id="${id}"`)));
  assert.doesNotMatch(visibleText(html), /UTC 형식으로 입력하세요/);
  assert.doesNotMatch(html, /data-testid="asset-batch-window-(?:summary|filter)"/);
});
