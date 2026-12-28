import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { AssetReadRow } from "../../src/components/management/assetBatchRead.ts";
import type { AssetRecord } from "../../src/components/management/contracts.ts";
import { createTestServer } from "../vite-test-cache.ts";

let vite: Awaited<ReturnType<typeof createTestServer>> | undefined;
let view: typeof import("../../src/components/management/AssetReceiptSummary.tsx");

before(async () => {
  vite = await createTestServer({
    root: fileURLToPath(new URL("../../", import.meta.url)),
    configFile: false,
    appType: "custom",
    server: { middlewareMode: true, ws: false, watch: null },
    optimizeDeps: { noDiscovery: true, include: [] },
  });
  view = await vite.ssrLoadModule("/src/components/management/AssetReceiptSummary.tsx") as typeof view;
});

after(async () => { await vite?.close(); });

const receivedAt = "2026-12-28T03:34:56.000Z";
const asOf = "2026-12-29T00:00:00.000Z";
const received = {
  kind: "active",
  siteId: "synthetic-site",
  name: "synthetic-asset",
  generation: 3,
  event: "replaced",
  recordedAt: receivedAt,
  lastReportAt: receivedAt,
  suspended: false,
  collectionOutage: false,
  firstReceipt: { generation: 3, sequence: 1, receivedAt },
} satisfies AssetRecord;
const retired = {
  kind: "retired",
  siteId: received.siteId,
  generation: received.generation,
  retiredAt: asOf,
} satisfies AssetRecord;
const waiting = { ...received, firstReceipt: null, lastReportAt: null };
const unknown = { ...received, firstReceipt: null };

function row(id: number, record: AssetRecord | null, expected: number | null = 3): AssetReadRow {
  return { id: `synthetic-${id}`, record, expected, asOf };
}

function renderSummary(rows: readonly AssetReadRow[], reviewCount: number): string {
  const html = renderToStaticMarkup(createElement(view.AssetReceiptSummary, { rows }));
  assert.match(html, /data-testid="asset-batch-receipt-summary"/);
  assert.match(html, new RegExp(`data-testid="asset-batch-review-count">확인 필요 ${reviewCount}대<`));
  return html.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ");
}

function assertCounts(summary: string, total: number, counts: readonly number[]): void {
  const [inactive, unmatched, receivedCount, waitingCount, unknownCount] = counts;
  assert.match(summary, new RegExp(`전체\\s*${total}\\s*대`));
  assert.match(summary, new RegExp(`활성\\s*외\\D*${inactive}(?!\\d)`));
  assert.match(summary, new RegExp(`(?:불일치|미입력)\\D*${unmatched}(?!\\d)`));
  assert.match(summary, new RegExp(`첫\\s*수신\\s*기록\\D*${receivedCount}(?!\\d)`));
  assert.match(summary, new RegExp(`첫\\s*보고\\s*대기\\D*${waitingCount}(?!\\d)`));
  assert.match(summary, new RegExp(`첫\\s*수신\\s*근거\\s*없음\\D*${unknownCount}(?!\\d)`));
}

test("summarizes 100 assets in five exclusive categories", () => {
  const matching = Array.from({ length: 95 }, (_, id) => row(id, {
    ...received,
    suspended: id === 0,
    collectionOutage: id === 1,
  }));
  const summary = renderSummary([
    ...matching,
    row(95, received, 2),
    row(96, received, null),
    row(97, retired),
    row(98, waiting),
    row(99, unknown),
  ], 5);
  assertCounts(summary, 100, [1, 2, 95, 1, 1]);
  assert.match(summary, /과거/);
  assert.match(summary, /현재\s*상태/);
  assert.match(summary, /30\s*분/);
});

test("counts inactive records before comparing generations and mismatches before receipt status", () => {
  assertCounts(renderSummary([
    row(0, null, null),
    row(1, { kind: "planned", siteId: received.siteId, name: received.name }),
    row(2, retired, null),
    row(3, waiting, 4),
    row(4, unknown, null),
  ], 5), 5, [3, 2, 0, 0, 0]);
});
