import assert from "node:assert/strict";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer } from "vite";
import type { ClientPage, ManagementHomeProps } from "../../src/components/management/contracts.ts";

const vite = await createServer({
  root: fileURLToPath(new URL("../..", import.meta.url)),
  configFile: false,
  plugins: [react()],
  optimizeDeps: { noDiscovery: true, include: [] },
  server: { middlewareMode: true, ws: false, watch: null },
  appType: "custom",
});
after(() => vite.close());

const { ManagementHome } = await vite.ssrLoadModule("/src/components/management/ManagementHome.tsx") as
  typeof import("../../src/components/management/ManagementHome.tsx");

const site = { id: "east", label: "동부 사업장" };
const noop = () => {};
const props: ManagementHomeProps = {
  filters: { q: "현장 단말", site: site.id, group: null, os: null, status: null,
    sort: { by: "name", direction: "asc" } },
  scope: { sites: [site], groups: [], os: [] },
  page: { kind: "loading" },
  pagination: { number: 1, hasPrevious: false, onPrevious: noop, onNext: noop },
  selection: { ids: [], onToggle: noop, onTogglePage: noop },
  activeDeviceId: null,
  onFiltersChange: noop, onResetFilters: noop, onOpenDevice: noop,
  onRetry: noop, onRegisterHeading: noop, onRegisterRow: noop,
};
const emptyPage: ClientPage = {
  items: [], total: 0, planned: 0, nextCursor: null, scopeRevision: "revision-1",
  asOf: "2026-12-27T00:00:00Z", collection: [],
  counts: { normal: 0, delayed: 0, "long-unreported": 0, "never-reported": 0, pending: 0 },
};

function render(overrides: Partial<Parameters<typeof ManagementHome>[0]> = {}) {
  return renderToStaticMarkup(createElement(ManagementHome, { ...props, ...overrides }));
}

for (const [label, page, message] of [
  ["로딩", props.page, "클라이언트 목록을 불러오는 중입니다."],
  ["빈 결과", { kind: "ready", data: emptyPage, refreshing: false }, "조건에 맞는 클라이언트가 없습니다"],
  ["재시도", { kind: "error", error: { status: 503, code: "unavailable" } }, 'data-testid="retry-list"'],
] as const) {
  test(`${label} 화면은 필터 바 아래에 적용 조건을 표시한다`, () => {
    const html = render({ page });
    assert.match(html, /data-testid="search".*data-testid="active-filters"/);
    assert.match(html, /data-testid="remove-filter-q"/);
    assert.match(html, /data-testid="remove-filter-site"/);
    assert.ok(html.indexOf(message) > html.indexOf('data-testid="active-filters"'));
  });
}

test("적용 조건이 없으면 요약을 숨기고 검색 입력을 유지한다", () => {
  const html = render({ filters: { ...props.filters, q: "", site: null } });
  assert.match(html, /data-testid="search"/);
  assert.doesNotMatch(html, /data-testid="active-filters"/);
});

test("관리자 전용 적용 조건은 각각 허용된 경우에만 표시한다", () => {
  const filters = { ...props.filters, policyReport: "terminal:deny", assignmentGap: "owner" } as const;
  const policy = render({ filters, policyAvailable: true });
  assert.match(policy, /data-testid="remove-filter-policyReport"/);
  assert.doesNotMatch(policy, /data-testid="remove-filter-assignmentGap"/);
  const assignment = render({ filters, assignmentGapAvailable: true });
  assert.match(assignment, /data-testid="remove-filter-assignmentGap"/);
  assert.doesNotMatch(assignment, /data-testid="remove-filter-policyReport"/);
});
