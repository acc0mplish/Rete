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

function assertAlertFilter(html: string, filter: string, name: string, count: number, affected: number, selected: boolean) {
  const buttons = Array.from(html.matchAll(/<button\b([^>]*)>(.*?)<\/button>/gs))
    .filter(([, attributes]) => attributes?.includes(`data-testid="queue-alert-filter-${filter}"`));
  assert.equal(buttons.length, 1, `expected one ${filter} filter button`);
  const [, attributes = "", content = ""] = buttons[0] ?? [];
  assert.match(attributes, /\btype="button"/);
  assert.match(attributes, new RegExp(`\\baria-pressed="${selected}"`));
  const label = content.replace(/<[^>]*>/g, " ");
  assert.ok(label.includes(name), label);
  assert.match(label, new RegExp(`(?<![0-9,])${count}곳`));
  assert.match(label, new RegExp(`(?<![0-9,])${affected}대`));
}

test("compares only current unreviewed sites in current order", () => {
  const basis = item("basis", { changeRevision: "b".repeat(64) });
  const added = item("added");
  const count = item("count", { affected: 3 });
  const decrease = item("decrease", { affected: 1 });
  const reopened = item("reopened");
  const cause = item("cause", { cause: "report-delay" });
  const baseline = page(item("reopened", { status: "mine" }), item("basis"), item("count"),
    item("cause"), item("decrease"), item("reviewed"), item("removed"), item("unchanged"));
  const current = page(basis, item("reviewed", { status: "unclaimed" }), added,
    item("unchanged"), count, reopened, cause, decrease);

  const previous = { cause: "collection-outage", affected: 2 };
  assert.deepEqual(queueChanges(baseline, current), [
    { item: basis, kind: "changed", previous },
    { item: added, kind: "added" },
    { item: count, kind: "changed", previous },
    { item: reopened, kind: "added" },
    { item: cause, kind: "changed", previous },
    { item: decrease, kind: "changed", previous },
  ]);
  assert.deepEqual(queueChanges(current, current), []);
  assert.deepEqual(queueChanges(baseline, { ...current, scopeRevision: "other-scope" }), []);
});

test("alerts SSR counts unique allowed sites before the ten-row limit and renders accessible filters", async () => {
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
    const current = page(...Array.from(sites.keys(), id => id === "0"
      ? item(id, { cause: "report-delay" })
      : item(id, { affected: id === "10" ? 20 : 2 })));
    const props = {
      alerts: queueChanges(page(item("0")), page(
        ...current.items.slice(0, 1),
        item("0", { affected: 90 }),
        item("forbidden-site", { cause: "report-delay", affected: 100 }),
        ...current.items.slice(1),
      )),
      sites,
      onOpen: () => assert.fail("unexpected navigation during SSR"),
      onReset: () => assert.fail("unexpected reset during SSR"),
      baselineAt: asOf,
      currentCount: current.items.length,
    };
    const html = renderToStaticMarkup(createElement(QueueAlerts, props));

    assert.match(html, /data-testid="queue-alerts"/);
    assert.match(html, /datetime="2026-12-28T00:00:00\.000Z"[^>]*>[^<]*9:00:00 KST/i);
    assertAlertFilter(html, "all", "전체", 11, 40, true);
    assertAlertFilter(html, "delay", "보고 지연", 1, 2, false);
    assertAlertFilter(html, "outage", "수집 장애", 10, 38, false);
    assert.match(html, /변경 알림 기준/);
    assert.match(html, /같은 중계 장애나 기기 복구를 뜻하지 않습니다/);
    assert.match(html, /role="status"[^>]*>현재 미확인 11곳 · 기준 대비 신규 10곳 · 변경 1곳/);
    assert.equal([...html.matchAll(/data-testid="queue-alert-row"/g)].length, 10);
    assert.match(html, /aria-label="지점 &lt;0&gt; 전체 진단 열기"/);
    assert.match(html, /변경 · 보고 지연 · 영향 기기 2대/);
    assert.equal([...html.matchAll(/data-testid="queue-alert-impact"/g)].length, 1);
    assert.match(html, /data-testid="queue-alert-reset"/);
    assert.match(html, /data-testid="queue-alert-more"/);
    assert.ok(!html.includes(revision));
    assert.ok(!html.includes("지점 &lt;10&gt;"));
    assert.ok(!html.includes("forbidden-site"));
    assert.equal([...html.matchAll(/data-site-id="0"/g)].length, 1);

    const basisRevision = "b".repeat(64);
    const impactAlerts = queueChanges(
      page(item("0"), item("1"), item("2"), item("3")),
      page(item("0", { affected: 3 }), item("1", { affected: 1 }),
        item("2", { cause: "report-delay" }), item("3", { changeRevision: basisRevision }), item("4")),
    );
    const impactHtml = renderToStaticMarkup(createElement(QueueAlerts, { ...props, alerts: impactAlerts }));
    const impacts = Array.from(impactHtml.matchAll(/data-testid="queue-alert-impact"[^>]*>(.*?)<\/p>/gs),
      ([, content]) => (content ?? "").replace(/<[^>]*>/g, ""));
    assert.equal(impacts.length, 4);
    const [increase = "", decrease = "", cause = "", basis = ""] = impacts;
    assert.match(increase, /기준 수집 장애 · 영향 기기 2대 → 현재 수집 장애 · 영향 기기 3대 · 증가/);
    assert.match(decrease, /기준 수집 장애 · 영향 기기 2대 → 현재 수집 장애 · 영향 기기 1대 · 감소/);
    assert.match(decrease, /복구를 판단할 수 없습니다/);
    assert.match(cause, /기준 수집 장애 · 영향 기기 2대 → 현재 보고 지연 · 영향 기기 2대 · 대수 동일/);
    assert.match(basis, /대수 동일 · 진단 근거 변경/);
    assert.ok(impacts.every(impact => impact.includes("영향 기기가 동일한지는 알 수 없습니다")));
    for (const raw of [revision, basisRevision, "collection-outage", "report-delay", "changeRevision"]) {
      assert.ok(!impactHtml.includes(raw), `unexpected raw value: ${raw}`);
    }

    const initial = renderToStaticMarkup(createElement(QueueAlerts, { ...props, alerts: [] }));
    assertAlertFilter(initial, "all", "전체", 0, 0, true);
    assertAlertFilter(initial, "delay", "보고 지연", 0, 0, false);
    assertAlertFilter(initial, "outage", "수집 장애", 0, 0, false);
    assert.match(initial, /현재 미확인 11곳 · 기준 대비 신규 0곳 · 변경 0곳/);
    assert.doesNotMatch(initial, /data-testid="queue-alert-(row|more)"/);
  } finally {
    await vite.close();
  }
});
