import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer, type ViteDevServer } from "vite";
import type { SiteReviewQueuePage } from "../../src/components/management/contracts.ts";
import type * as QueueView from "../../src/components/management/SiteReviewQueue.tsx";

let vite: ViteDevServer | undefined;
let view: typeof QueueView;

before(async () => {
  vite = await createServer({
    root: fileURLToPath(new URL("../../", import.meta.url)),
    configFile: false,
    appType: "custom",
    server: { middlewareMode: true, ws: false, watch: null },
    optimizeDeps: { noDiscovery: true, include: [] },
  });
  view = await vite.ssrLoadModule("/src/components/management/SiteReviewQueue.tsx") as typeof QueueView;
});
after(async () => { await vite?.close(); });

const sites = Array.from({ length: 11 }, (_, index) => ({
  id: `site-${index}`,
  label: index === 0 || index === 10 ? "서울" : `지점 ${index}`,
}));
const page: SiteReviewQueuePage = {
  scopeRevision: "revision",
  asOf: "2026-12-28T00:00:00.000Z",
  items: sites.map(({ id }, index) => ({
    siteId: id,
    status: index < 2 || index === 10 ? "new" : "mine",
    cause: index === 1 ? "collection-outage" : "report-delay",
    affected: index + 1,
  })),
};
type ResultsProps = Parameters<typeof view.SiteReviewQueueResults>[0];
const unexpected = () => assert.fail("SSR invoked a queue callback");

function render(overrides: Partial<ResultsProps> = {}) {
  return renderToStaticMarkup(createElement(view.SiteReviewQueueResults, {
    page,
    sites: view.reviewQueueSiteOptions(sites),
    filters: { status: "all", cause: "all" },
    limit: 10,
    onOpen: unexpected,
    onMore: unexpected,
    ...overrides,
  }));
}

function rowIds(html: string) {
  return [...html.matchAll(/<li\b[^>]*data-testid="review-queue-row"[^>]*data-site-id="([^"]+)"/g)]
    .map(match => match[1]);
}

function assertSubtotal(html: string, siteCount: number, affected: number) {
  const subtotal = html.match(/<([\w-]+)\b[^>]*data-testid="review-queue-matches"[^>]*>([\s\S]*?)<\/\1>/)?.[2];
  assert.ok(subtotal, "expected a filtered subtotal");
  const text = subtotal.replace(/<[^>]*>/g, " ");
  assert.match(text, new RegExp(`(?:^|[^\\d])${siteCount}\\s*곳`));
  assert.match(text, new RegExp(`(?:^|[^\\d])${affected}\\s*대`));
}

test("browse controls are optional and name the exact same-name site in each row", () => {
  assert.doesNotMatch(render({ limit: 20 }), /data-testid="review-queue-browse"/);
  const html = render({ limit: 20, onBrowseClients: unexpected });
  for (const id of ["site-0", "site-10"]) {
    const row = html.match(new RegExp(`<li\\b[^>]*data-site-id="${id}"[^>]*>[\\s\\S]*?<\\/li>`))?.[0];
    assert.ok(row, `missing row for ${id}`);
    const button = row.match(/<button\b[^>]*data-testid="review-queue-browse"[^>]*>/)?.[0];
    assert.ok(button, `missing browse button for ${id}`);
    assert.ok(button.includes(`서울 (${id})`));
    assert.match(button, /aria-label="[^"]*서울 \(site-\d+\)[^"]*"/);
    assert.match(row, /data-testid="review-queue-open"/);
  }
});

test("search applies before the ten-row limit and includes the displayed ID suffix", () => {
  const initial = render();
  assert.deepEqual(rowIds(initial), sites.slice(0, 10).map(site => site.id));
  assert.match(initial, /data-testid="review-queue-more"/);
  assertSubtotal(initial, 11, 66);

  for (const query of [" SITE-10 ", "서울 (site-10)".normalize("NFD")]) {
    const html = render({ filters: { status: "all", cause: "all", query } });
    assert.deepEqual(rowIds(html), ["site-10"]);
    assert.doesNotMatch(html, /data-testid="review-queue-more"/);
    assertSubtotal(html, 1, 11);
  }
});

test("status, cause and query combine and preserve whole-queue totals", () => {
  const html = render({ filters: { status: "new", cause: "report-delay", query: "site-" } });
  assert.deepEqual(rowIds(html), ["site-0", "site-10"]);
  assertSubtotal(html, 2, 12);
  assert.match(html, /영향 기기 합계<\/dt><dd>66대/);

  const empty = render({ filters: { status: "mine", cause: "report-delay", query: "서울" } });
  assert.deepEqual(rowIds(empty), []);
  assertSubtotal(empty, 0, 0);
  assert.match(empty, /필터에 해당하는 사업장이 없습니다/);
  assert.doesNotMatch(empty, /data-testid="review-queue-more"/);
});

test("a literal markup-like search matches a site whose displayed name is escaped", () => {
  const label = '<img src="review-probe"> & 서울';
  const html = render({
    sites: view.reviewQueueSiteOptions(sites.map(site => site.id === "site-10" ? { ...site, label } : site)),
    filters: { status: "all", cause: "all", query: '<img src="review-probe">' },
    onBrowseClients: unexpected,
  });
  assert.deepEqual(rowIds(html), ["site-10"]);
  assert.doesNotMatch(html, /<img\b/);
  assert.match(html, /&lt;img src=&quot;review-probe&quot;&gt; &amp; 서울/);
});

/*
 * Main's synthetic Chrome acceptance checks at 390px:
 * - Type markup-like text into search. Verify its literal value and no injected DOM.
 * - Set status, cause and search, then reset. Verify all three clear and zero requests.
 * - Open a matching diagnosis and return. Verify the query and triggering button focus.
 * - Collapse and reopen. Verify search and filters reset.
 * - Without client permission, verify browse buttons are hidden. Change permissions
 *   after rendering a permitted row and verify its stale action cannot navigate.
 * - Search for the eleventh row by its same-name display suffix. Browse and verify
 *   the exact siteId, group=null, no selected device and zero diagnosis mutations.
 */
