import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer } from "vite";
import type { SiteReviewQueueItem, SiteReviewQueuePage } from "../../src/components/management/contracts.ts";
import { queueChanges } from "../../src/components/management/queueChanges.ts";

const asOf = "2026-12-28T00:00:00.000Z";
const revision = "a".repeat(64);

function item(siteId: string, overrides: Partial<SiteReviewQueueItem> = {}): SiteReviewQueueItem {
  return { siteId, status: "new", cause: "collection-outage", affected: 2, changeRevision: revision, ...overrides };
}

function page(...items: SiteReviewQueueItem[]): SiteReviewQueuePage {
  return { items, asOf, scopeRevision: "scope" };
}

test("compares only current unreviewed sites in current order", () => {
  const basis = item("basis", { changeRevision: "b".repeat(64) });
  const added = item("added");
  const count = item("count", { affected: 3 });
  const reopened = item("reopened");
  const cause = item("cause", { cause: "report-delay" });
  const baseline = page(item("reopened", { status: "mine" }), item("basis"), item("count"),
    item("cause"), item("reviewed"), item("removed"), item("unchanged"));
  const current = page(basis, item("reviewed", { status: "unclaimed" }), added,
    item("unchanged"), count, reopened, cause);

  assert.deepEqual(queueChanges(baseline, current), [
    { item: basis, kind: "changed" },
    { item: added, kind: "added" },
    { item: count, kind: "changed" },
    { item: reopened, kind: "added" },
    { item: cause, kind: "changed" },
  ]);
  assert.deepEqual(queueChanges(current, current), []);
  assert.deepEqual(queueChanges(baseline, { ...current, scopeRevision: "other-scope" }), []);
});

test("alerts SSR shows the KST baseline, totals, ten rows and no revisions", async () => {
  const vite = await createServer({
    root: fileURLToPath(new URL("../../", import.meta.url)),
    configFile: false,
    appType: "custom",
    server: { middlewareMode: true, ws: false, watch: null },
    optimizeDeps: { noDiscovery: true, include: [] },
  });
  try {
    const { QueueAlerts } = await vite.ssrLoadModule("/src/components/management/QueueAlerts.tsx") as
      typeof import("../../src/components/management/QueueAlerts.tsx");
    const sites = new Map(Array.from({ length: 11 }, (_, index) => [
      String(index), { id: String(index), label: `지점 <${index}>` },
    ] as const));
    const current = page(...Array.from(sites.keys(), id => item(id, { cause: "report-delay" })));
    const props = {
      alerts: queueChanges(page(item("0")), current),
      sites,
      onOpen: () => assert.fail("unexpected navigation during SSR"),
      onReset: () => assert.fail("unexpected reset during SSR"),
      baselineAt: asOf,
      currentCount: current.items.length,
    };
    const html = renderToStaticMarkup(createElement(QueueAlerts, props));

    assert.match(html, /data-testid="queue-alerts"/);
    assert.match(html, /datetime="2026-12-28T00:00:00\.000Z"[^>]*>[^<]*9:00:00 KST/i);
    assert.match(html, /role="status"[^>]*>현재 미확인 11곳 · 기준 대비 신규 10곳 · 변경 1곳/);
    assert.equal([...html.matchAll(/data-testid="queue-alert-row"/g)].length, 10);
    assert.match(html, /aria-label="지점 &lt;0&gt; 전체 진단 열기"/);
    assert.match(html, /변경 · 보고 지연 · 영향 기기 2대/);
    assert.match(html, /data-testid="queue-alert-reset"/);
    assert.match(html, /data-testid="queue-alert-more"/);
    assert.ok(!html.includes(revision));
    assert.ok(!html.includes("지점 &lt;10&gt;"));

    const initial = renderToStaticMarkup(createElement(QueueAlerts, { ...props, alerts: [] }));
    assert.match(initial, /현재 미확인 11곳 · 기준 대비 신규 0곳 · 변경 0곳/);
    assert.doesNotMatch(initial, /data-testid="queue-alert-(row|more)"/);
  } finally {
    await vite.close();
  }
});
