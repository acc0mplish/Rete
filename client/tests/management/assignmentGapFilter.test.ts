import assert from "node:assert/strict";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer } from "vite";
import type { ClientFilters, ClientPage, ManagementHomeProps } from "../../src/components/management/contracts.ts";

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
const emptyPage: ClientPage = {
  items: [], total: 0, nextCursor: null, scopeRevision: "revision-1", asOf: "2026-12-27T00:00:00Z",
  collection: [], planned: 0,
  counts: { normal: 0, delayed: 0, "long-unreported": 0, "never-reported": 0, pending: 0 },
};
const noop = () => {};
const props: ManagementHomeProps = {
  filters,
  scope: { sites: [site], groups: [group], os: [] },
  page: { kind: "loading" },
  pagination: { number: 1, hasPrevious: false, onPrevious: noop, onNext: noop },
  selection: { ids: [], onToggle: noop, onTogglePage: noop },
  activeDeviceId: null,
  onFiltersChange: noop, onResetFilters: noop, onOpenDevice: noop,
  onRetry: noop, onRegisterHeading: noop, onRegisterRow: noop,
};

function render(overrides: Partial<Parameters<typeof ManagementHome>[0]>) {
  return renderToStaticMarkup(createElement(ManagementHome, { ...props, ...overrides }));
}

test("assignment gap options are available during loading only when enabled", () => {
  const html = render({ assignmentGapAvailable: true });
  assert.match(html, /data-testid="assignment-gap-filter"/);
  assert.match(html, /<option value="" selected="">배정 상태 전체<\/option>/);
  for (const [value, label] of [
    ["group", "그룹 미배정"], ["owner", "담당자 미배정"], ["tags", "태그 없음"], ["any", "하나 이상 미배정"],
  ]) assert.ok(html.includes(`<option value="${value}">${label}</option>`));
  assert.doesNotMatch(render({ filters: { ...filters, assignmentGap: "owner" } }),
    /assignment-gap-filter|담당자 미배정|조건 초기화/);
  assert.doesNotMatch(render({ assignmentGapAvailable: true,
    page: { kind: "error", error: { status: 403, code: "forbidden" } } }), /assignment-gap-filter/);
});

test("assignment gap alone renders filtered empty state and reset", () => {
  const html = render({
    assignmentGapAvailable: true,
    filters: { ...filters, assignmentGap: "tags" },
    page: { kind: "ready", refreshing: false, data: { ...emptyPage, assignmentGap: "tags" } },
  });
  assert.match(html, /<option value="tags" selected="">태그 없음<\/option>/);
  assert.match(html, /조건에 맞는 클라이언트가 없습니다/);
  assert.match(html, /조건 초기화/);
  assert.doesNotMatch(html, /그룹을 지정하면|device-row|select-results/);
});

test("explicit group and group gap retain both selections and explain the empty intersection", () => {
  const html = render({
    assignmentGapAvailable: true,
    filters: { ...filters, q: "단말", site: site.id, group: group.id, assignmentGap: "group" },
    page: { kind: "ready", refreshing: false, data: { ...emptyPage, assignmentGap: "group" } },
  });
  assert.match(html, /value="단말"/);
  assert.match(html, /<option value="east" selected="">동부<\/option>/);
  assert.match(html, /<option value="ops" selected="">운영<\/option>/);
  assert.match(html, /<option value="group" selected="">그룹 미배정<\/option>/);
  assert.match(html, /그룹을 지정하면 그룹 미배정 기기는 조회되지 않습니다/);
});
