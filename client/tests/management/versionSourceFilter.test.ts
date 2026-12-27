import assert from "node:assert/strict";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer } from "vite";
import { removeFilter } from "../../src/components/management/activeFilters.ts";
import type { ClientFilters, ClientPage, DeviceRow, ManagementHomeProps, VersionSource } from
  "../../src/components/management/contracts.ts";

const vite = await createServer({
  root: fileURLToPath(new URL("../..", import.meta.url)),
  configFile: false,
  plugins: [react()],
  server: { middlewareMode: true, ws: false, watch: null },
  appType: "custom",
});
after(() => vite.close());

const { ManagementHome } = await vite.ssrLoadModule("/src/components/management/ManagementHome.tsx") as
  typeof import("../../src/components/management/ManagementHome.tsx");

const site = { id: "east", label: "동부" };
const group = { id: "ops", label: "운영", siteId: site.id };
const filters: ClientFilters = {
  q: "", site: null, group: null, os: null, status: null,
  sort: { by: "name", direction: "asc" },
};
const asOf = "2026-12-27T00:00:00Z";
const sources: readonly VersionSource[] = ["desktop", "other", "unreported"];
const rows: DeviceRow[] = sources.map(versionSource => ({
  id: versionSource, name: "단말", alias: null, site, group, owner: null, os: "macos", version: "1.0.0",
  versionSource, lastReportAt: versionSource === "unreported" ? null : asOf,
  reportState: versionSource === "unreported" ? "never-reported" : "normal",
}));
const data: ClientPage = {
  items: rows, total: 3, nextCursor: null, scopeRevision: "revision-1", asOf,
  collection: [], planned: 0,
  counts: { normal: 2, delayed: 0, "long-unreported": 0, "never-reported": 1, pending: 0 },
  versionSourceCounts: { desktop: 1, other: 1, unreported: 1 },
};
const noop = () => {};
const props: ManagementHomeProps = {
  filters,
  scope: { sites: [site], groups: [group], os: [] },
  page: { kind: "ready", refreshing: false, data },
  pagination: { number: 1, hasPrevious: false, onPrevious: noop, onNext: noop },
  selection: { ids: [], onToggle: noop, onTogglePage: noop },
  activeDeviceId: null,
  onFiltersChange: noop, onResetFilters: noop, onOpenDevice: noop,
  onRetry: noop, onRegisterHeading: noop, onRegisterRow: noop,
};

function render(overrides: Partial<ManagementHomeProps> = {}) {
  return renderToStaticMarkup(createElement(ManagementHome, { ...props, ...overrides }));
}

test("version source counts and row labels render without version targets", () => {
  const html = render();
  assert.match(html, /data-testid="version-source-filter"/);
  assert.match(html, /<option value="" selected="">전체 버전 근거 \(3대\)<\/option>/);
  for (const [source, label] of [
    ["desktop", "데스크톱 파일 근거 있음"], ["other", "데스크톱 근거 없는 보고"], ["unreported", "미보고"],
  ]) {
    assert.ok(html.includes(`<option value="${source}">${label} (1대)</option>`));
    assert.ok(html.includes(`data-testid="version-source-row">${label}</span>`));
  }
  const hint = html.match(/aria-describedby="([^"]+)" data-testid="version-source-filter"/)?.[1];
  assert.ok(hint && html.includes(`id="${hint}" class="rm-list-secondary rm-list-version-source-hint"`));
  assert.match(html, /실제 설치를 증명하지 않습니다/);
  assert.doesNotMatch(html, /version-state-filter/);
});

test("legacy replies omit source controls and row labels", () => {
  assert.doesNotMatch(render({
    page: { kind: "ready", refreshing: false, data: {
      ...data, versionSourceCounts: undefined, items: rows.map(({ versionSource, ...row }) => row),
    } },
  }), /version-source-(filter|row|hint)/);
  assert.doesNotMatch(render({ page: { kind: "loading" } }), /version-source-filter/);
});

test("source filtering intersects with group, feature and target conditions", () => {
  const otherFilters = {
    ...filters, group: group.id, feature: "core.host", featureStatus: "available", versionState: "below",
  } as const satisfies ClientFilters;
  const applied = { ...otherFilters, versionSource: "desktop" } as const;
  const html = render({
    filters: applied,
    page: { kind: "ready", refreshing: false, data: {
      ...data, featureFilters: true, versionSource: "desktop", items: [], total: 0,
      counts: { ...data.counts, normal: 0, "never-reported": 0 },
    } },
  });
  assert.match(html, /<option value="desktop" selected="">/);
  assert.match(html, /<option value="ops" selected="">/);
  assert.match(html, /<option value="core.host" selected="">/);
  assert.match(html, /data-testid="remove-filter-versionState"/);
  assert.match(html, /data-testid="remove-filter-versionSource"/);
  assert.match(html, /조건에 맞는 클라이언트가 없습니다/);
  assert.match(html, /조건 초기화/);
  assert.deepEqual(removeFilter(applied, "versionSource"), { ...otherFilters, versionSource: null });
});

test("failed lookup leaves source removal, reset and selection clear available", () => {
  const html = render({
    filters: { ...filters, versionSource: "desktop" },
    page: { kind: "error", error: { status: 503, code: "unavailable" } },
    selection: { ...props.selection, ids: ["desktop"], totalSelected: 1, onClear: noop, onSelectAll: noop },
  });
  assert.match(html, /data-testid="remove-filter-versionSource"/);
  assert.match(html, /조건 초기화/);
  assert.match(html, /data-testid="clear-selection"/);
  assert.doesNotMatch(html, /version-source-filter|select-results/);
});
