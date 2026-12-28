import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { AssetRecord } from "../../src/components/management/contracts.ts";
import { createTestServer } from "../vite-test-cache.ts";

let vite: Awaited<ReturnType<typeof createTestServer>> | undefined;
let view: typeof import("../../src/components/management/AssetFirstReceipt.tsx");

before(async () => {
  vite = await createTestServer({
    root: fileURLToPath(new URL("../../", import.meta.url)),
    configFile: false,
    appType: "custom",
    server: { middlewareMode: true, ws: false, watch: null },
    optimizeDeps: { noDiscovery: true, include: [] },
  });
  view = await vite.ssrLoadModule("/src/components/management/AssetFirstReceipt.tsx") as typeof view;
});

after(async () => { await vite?.close(); });

const earlier = "2026-12-28T03:34:55.999Z";
const receivedAt = "2026-12-28T03:34:56.000Z";
const later = "2026-12-28T03:34:56.001Z";
const active = {
  kind: "active",
  siteId: "site",
  name: "asset",
  generation: 3,
  lastReportAt: later,
  suspended: false,
  collectionOutage: false,
  event: "replaced",
  recordedAt: earlier,
} satisfies AssetRecord;

const firstReceipt = { generation: active.generation, sequence: 47, receivedAt };
const marker = /data-testid="asset-batch-first"/g;
const warning = /첫 수신 시각이 마지막 보고 수신 시각보다 늦습니다/;

function render(record: AssetRecord | null) {
  return renderToStaticMarkup(createElement("dl", null, createElement(view.AssetFirstReceipt, { record })));
}

test("classifies active receipts and hides unprovided evidence", () => {
  const received = { ...active, firstReceipt };
  const waiting = { ...active, firstReceipt: null, lastReportAt: null };
  const unknown = { ...active, firstReceipt: null };
  const omitted = { ...active, lastReportAt: null };

  assert.equal(view.receiptKind(received), "received");
  assert.equal(view.receiptKind(waiting), "waiting");
  assert.equal(view.receiptKind(unknown), "unknown");
  assert.equal(view.receiptKind(omitted), "unknown");
  assert.equal(render(omitted), "<dl></dl>");

  for (const [record, label] of [[waiting, "첫 보고 대기"], [unknown, "첫 수신 근거 없음"]] as const) {
    assert.equal(render(record), `<dl><dt>현재 결속의 첫 수신</dt><dd data-testid="asset-batch-first">${label}</dd></dl>`);
  }
});

test("renders the first sequence and UTC time once, preserving reversed timestamps", () => {
  for (const lastReportAt of [earlier, receivedAt, later]) {
    const record = { ...active, lastReportAt, firstReceipt };
    const html = render(record);
    assert.equal(html.match(marker)?.length, 1);
    assert.match(html, /순번 47/);
    assert.ok(html.includes(`<time dateTime="${receivedAt}">2026-12-28 03:34:56.000 UTC</time>`));
    assert.equal(warning.test(html), lastReportAt === earlier);
  }
});

test("missing, planned, and retired records are inactive and render nothing", () => {
  const records: (AssetRecord | null)[] = [
    null,
    { kind: "planned", siteId: active.siteId, name: active.name },
    { kind: "retired", siteId: active.siteId, generation: active.generation, retiredAt: later },
  ];
  for (const record of records) {
    assert.equal(view.receiptKind(record), "inactive");
    assert.equal(render(record), "<dl></dl>");
  }
});
