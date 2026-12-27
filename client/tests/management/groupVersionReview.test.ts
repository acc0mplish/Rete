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
  optimizeDeps: { noDiscovery: true, include: [] },
  appType: "custom",
});
after(() => vite.close());

const { ManagementHome } = await vite.ssrLoadModule("/src/components/management/ManagementHome.tsx") as
  typeof import("../../src/components/management/ManagementHome.tsx");
const { groupVersionFilters } = await vite.ssrLoadModule("/src/components/management/GroupVersionReview.tsx") as
  typeof import("../../src/components/management/GroupVersionReview.tsx");

const filters = {
  q: "desk", site: "east", group: "ops", os: "linux", status: "delayed", versionState: "below",
  sort: { by: "name", direction: "asc" }, policyReport: "terminal:allow",
  reportMode: "suspended", feature: "terminal", featureStatus: "unknown",
} as const satisfies ClientFilters;
const data: ClientPage = {
  items: [], total: 0, nextCursor: null, scopeRevision: "rev", asOf: "2026-12-27T00:00:00Z",
  collection: [], planned: 0,
  counts: { normal: 0, delayed: 0, "long-unreported": 0, "never-reported": 0, pending: 0 },
  policyReport: filters.policyReport,
  versionCounts: { below: 12, met: 1, unknown: 3, unconfigured: 0 },
};
const noop = () => {};
const props: Parameters<typeof ManagementHome>[0] = {
  filters, policyAvailable: true, page: { kind: "ready", data },
  scope: {
    sites: [{ id: "east", label: "동부" }, { id: "west", label: "서부" }],
    groups: [{ id: "ops", label: "운영팀", siteId: "east" }],
    os: [],
  },
  pagination: { number: 2, hasPrevious: true, onPrevious: noop, onNext: noop },
  selection: { ids: [], onToggle: noop, onTogglePage: noop },
  activeDeviceId: null,
  onFiltersChange: noop, onResetFilters: noop, onOpenDevice: noop, onRetry: noop,
  onRegisterHeading: noop, onRegisterRow: noop,
};

function render(overrides: Partial<typeof props> = {}) {
  return renderToStaticMarkup(createElement(ManagementHome, { ...props, ...overrides }));
}

test("shows group and policy with server counts even on an empty filtered page", () => {
  const section = render().match(/data-testid="group-version-review"[^>]*>(.*?)<\/section>/)?.[1] ?? "";
  assert.match(section, /운영팀.*터미널 · 허용/);
  assert.match(section, /전체 페이지를 집계/);
  assert.match(section, /group-version-below" aria-pressed="true">목표 미달 12대/);
  assert.match(section, /group-version-met" aria-pressed="false">목표 충족 1대/);
  assert.match(section, /group-version-unknown" aria-pressed="false">보고 없음 3대/);
  assert.match(section, /group-version-unconfigured" disabled="" aria-pressed="false">목표 미지정 0대/);
  assert.match(section, /group-version-reset">버전·보고 상태 초기화/);
});

test("hides review unless scope, policy and current response all qualify", () => {
  const ready = (overrides: Partial<ClientPage>): ManagementHomeProps["page"] =>
    ({ kind: "ready", data: { ...data, ...overrides } });
  for (const overrides of [
    { policyAvailable: false },
    { filters: { ...filters, group: null } },
    { filters: { ...filters, group: "removed" } },
    { filters: { ...filters, site: "west" } },
    { filters: { ...filters, policyReport: null } },
    { page: { kind: "loading" } },
    { page: { kind: "ready", data, refreshing: true } },
    { page: ready({ policyReport: undefined }) },
    { page: ready({ policyReport: "terminal:deny" }) },
    { page: ready({ versionCounts: undefined }) },
  ] satisfies Partial<typeof props>[]) {
    assert.doesNotMatch(render(overrides), /data-testid="group-version-review"/);
  }
});

test("version shortcuts and reset preserve all other list conditions", () => {
  for (const versionState of ["below", "met", "unknown", "unconfigured", null] as const) {
    assert.deepEqual(groupVersionFilters(filters, versionState), { ...filters, versionState, status: null });
  }
});
