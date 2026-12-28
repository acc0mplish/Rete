import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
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

function render(value: string): string {
  return renderToStaticMarkup(createElement(view.RolloutWindow, { rows, value, onChange: () => {} }));
}

function visibleText(html: string): string {
  return html.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim();
}

test("summarizes 95 matching and five unconfirmed assets in the full batch", () => {
  const html = render(start);
  assert.match(html, /data-testid="asset-batch-start"/);
  assert.match(html, /autocomplete="off"/i);
  assert.match(html, /data-testid="asset-batch-window-summary"/);
  const summary = visibleText(html);
  assert.match(summary, /전체 100\s*대/);
  assert.match(summary, /30분 이내 95\s*대/);
  assert.match(summary, /30분 초과 0\s*대/);
  assert.match(summary, /시작 전 등록 0\s*대/);
  assert.match(summary, /미확인 5\s*대/);
  assert.ok(summary.includes("2026-12-28T00:30:00.000Z"));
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
