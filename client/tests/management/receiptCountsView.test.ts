import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer } from "vite";
import type { ClientFilters, ClientPage, ManagementHomeProps } from
  "../../src/components/management/contracts.ts";

const filters: ClientFilters = {
  q: "", site: null, group: null, os: null, status: null,
  sort: { by: "name", direction: "asc" },
};
const asOf = "2026-12-28T00:00:00Z";
const site = { id: "synthetic-site", label: "합성 지점" };
const group = { id: "synthetic-group", label: "합성 그룹", siteId: site.id };
const data: ClientPage = {
  asOf, scopeRevision: "synthetic-revision", collection: [], planned: 0,
  total: 1234609, nextCursor: "synthetic-next",
  counts: { normal: 1234604, delayed: 0, "long-unreported": 0, "never-reported": 5, pending: 0 },
  reportModeCounts: { accepting: 1234569, suspended: 40 },
  versionSourceCounts: { desktop: 1234567, other: 37, unreported: 5 },
  receiptCounts: { waiting: 2, suspendedEmpty: 3, received: 1234567, suspendedReceived: 37 },
  items: [{
    id: "synthetic-device", name: "합성 단말 <A> & B", alias: null, site, group, owner: null,
    os: "macos", version: "1.0.0", versionSource: "desktop", lastReportAt: asOf, reportState: "normal",
  }],
};
const empty: ClientPage = {
  ...data, total: 0, items: [], nextCursor: null,
  counts: { normal: 0, delayed: 0, "long-unreported": 0, "never-reported": 0, pending: 0 },
  receiptCounts: { waiting: 0, suspendedEmpty: 0, received: 0, suspendedReceived: 0 },
};

function button(markup: string, id: "receipt-waiting" | "receipt-suspended-empty"): string {
  const tag = markup.match(new RegExp(`<button\\b[^>]*\\bdata-testid="${id}"[^>]*>`))?.[0];
  assert.ok(tag, `missing button ${id}`);
  assert.match(tag, /\stype="button"/);
  return tag;
}

test("report receipt counts on the management home", async t => {
  const vite = await createServer({
    root: fileURLToPath(new URL("../..", import.meta.url)),
    configFile: false,
    plugins: [react()],
    server: { middlewareMode: true, ws: false, watch: null },
    appType: "custom",
  });
  try {
    const { ManagementHome } = await vite.ssrLoadModule("/src/components/management/ManagementHome.tsx") as
      typeof import("../../src/components/management/ManagementHome.tsx");
    const noop = () => {};
    const props: ManagementHomeProps = {
      filters,
      scope: { sites: [site], groups: [group], os: [] },
      page: { kind: "ready", refreshing: false, data },
      pagination: { number: 1, hasPrevious: false, onPrevious: noop, onNext: noop },
      selection: {
        ids: [],
        onToggle: () => assert.fail("unexpected selection during SSR"),
        onTogglePage: () => assert.fail("unexpected page selection during SSR"),
      },
      activeDeviceId: null,
      onFiltersChange: () => assert.fail("unexpected filter change during SSR"),
      onResetFilters: noop, onOpenDevice: noop, onRetry: noop,
      onRegisterHeading: noop, onRegisterRow: noop,
    };

    function render(overrides: Partial<ManagementHomeProps> = {}) {
      return renderToStaticMarkup(createElement(ManagementHome, { ...props, ...overrides }));
    }

    await t.test("a partial page shows the matching totals and two non-submit actions", () => {
      const html = render();
      const panel = html.match(/<details\b[^>]*\bdata-testid="receipt-counts"[^>]*>[\s\S]*?<\/details>/)?.[0];
      assert.ok(panel);
      const summary = panel.match(/<summary\b[^>]*>([\s\S]*?)<\/summary>/)?.[1];
      assert.ok(summary);
      assert.match(summary, /보고 수신 내역/);
      assert.match(summary.replace(/<[^>]+>/g, " "), /\b5\s*대/);
      const text = panel.replace(/<[^>]+>/g, " ").replace(/,/g, "");
      assert.match(text, /미수신 · 수락 중\s+2\s*대/);
      assert.match(text, /미수신 · 정지\s+3\s*대/);
      assert.match(text, /수신 이력 · 수락 중\s+1234567\s*대/);
      assert.match(text, /수신 이력 · 정지\s+37\s*대/);
      assert.match(text, /전체/);
      assert.match(text, /실시간/);
      assert.match(text, /정상/);
      assert.equal(panel.match(/<button\b/g)?.length, 2);
      assert.doesNotMatch(button(panel, "receipt-waiting"), /\sdisabled\b/);
      assert.doesNotMatch(button(panel, "receipt-suspended-empty"), /\sdisabled\b/);
    });

    await t.test("legacy, loading, and refreshing results hide receipt counts", () => {
      const { receiptCounts: _receiptCounts, ...legacy } = data;
      for (const page of [
        { kind: "ready", refreshing: false, data: legacy },
        { kind: "ready", refreshing: true, data },
        { kind: "loading" },
      ] satisfies ManagementHomeProps["page"][]) {
        assert.doesNotMatch(render({ page }), /data-testid="receipt-(counts|waiting|suspended-empty)"/);
      }
    });

    await t.test("zero matches disable both actions", () => {
      const html = render({ page: { kind: "ready", refreshing: false, data: empty } });
      assert.match(button(html, "receipt-waiting"), /\sdisabled\b/);
      assert.match(button(html, "receipt-suspended-empty"), /\sdisabled\b/);
    });

    await t.test("each already-applied receipt filter disables its positive-count action", () => {
      for (const [reportMode, id, count] of [
        ["accepting", "receipt-waiting", 2],
        ["suspended", "receipt-suspended-empty", 3],
      ] as const) {
        const filtered: ClientPage = {
          ...empty, total: count, versionSource: "unreported", nextCursor: "synthetic-next",
          counts: { ...empty.counts, "never-reported": count },
          receiptCounts: {
            waiting: reportMode === "accepting" ? count : 0,
            suspendedEmpty: reportMode === "suspended" ? count : 0,
            received: 0, suspendedReceived: 0,
          },
        };
        const html = render({
          filters: { ...filters, versionSource: "unreported", reportMode },
          page: { kind: "ready", refreshing: false, data: filtered },
        });
        assert.match(button(html, id), /\sdisabled\b/);
      }
    });
  } finally {
    await vite.close();
  }
});
