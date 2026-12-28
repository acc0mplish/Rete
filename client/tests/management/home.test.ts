import assert from "node:assert/strict";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer } from "vite";
import { clientQuery } from "../../src/components/management/contracts.ts";
import type {
  ClientFilters, ClientPage, DeviceRow, ManagementHomeProps, SiteDiagnostic,
} from "../../src/components/management/contracts.ts";

const vite = await createServer({
  root: fileURLToPath(new URL("../..", import.meta.url)),
  configFile: false,
  plugins: [react()],
  server: { middlewareMode: true, ws: false, watch: null },
  appType: "custom",
});
after(() => vite.close());

const {
  ManagementHome, VersionStateFilter, toggleReportFilter, changeSite, nextSort, pendingSearch, pageSelection,
} = await vite.ssrLoadModule("/src/components/management/ManagementHome.tsx") as
  typeof import("../../src/components/management/ManagementHome.tsx");
const { changeFeature } = await vite.ssrLoadModule("/src/components/management/FeatureFilter.tsx") as
  typeof import("../../src/components/management/FeatureFilter.tsx");

const filters: ClientFilters = {
  q: "",
  site: null,
  group: null,
  os: null,
  status: null,
  sort: { by: "lastReportAt", direction: "desc" },
};
const site = { id: "east", label: "동부 사업장" };
const group = { id: "support", label: "운영팀", siteId: site.id };
const device: DeviceRow = {
  id: "device-001",
  name: "현장 단말",
  alias: null,
  site,
  group,
  owner: "운영 담당",
  os: "windows",
  version: "1.2.3",
  lastReportAt: "2026-12-27T00:28:02.000Z",
  reportState: "delayed",
};
const page: ClientPage = {
  asOf: "2026-12-27T00:32:00.000Z",
  scopeRevision: "revision-1",
  collection: [],
  counts: { normal: 1060, delayed: 100, "long-unreported": 40, "never-reported": 12, pending: 0 },
  planned: 20,
  total: 100,
  items: [device, { ...device, id: "device-002" }],
  nextCursor: "next-page",
};

const noop = () => {};
const props: ManagementHomeProps = {
  filters: { ...filters, status: "delayed" },
  scope: {
    sites: [site, { id: "west", label: "서부 사업장" }],
    groups: [group],
    os: [{ id: "windows", label: "Windows" }],
  },
  page: { kind: "ready", data: page, refreshing: false },
  pagination: { number: 1, hasPrevious: false, onPrevious: noop, onNext: noop },
  selection: { ids: [device.id], onToggle: noop, onTogglePage: noop },
  activeDeviceId: device.id,
  onFiltersChange: noop,
  onResetFilters: noop,
  onOpenDevice: noop,
  onRetry: noop,
  onRegisterHeading: noop,
  onRegisterRow: noop,
};

function render(overrides: Partial<ManagementHomeProps> = {}) {
  return renderToStaticMarkup(createElement(ManagementHome, { ...props, ...overrides }));
}

test("보고 정지는 해당 행에만 표시하고 기존 보고 상태와 수신 시각을 유지한다", () => {
  const html = render({
    page: {
      kind: "ready",
      data: { ...page, items: [{ ...device, reportSuspended: true }, { ...device, id: "device-002" }] },
      refreshing: false,
    },
  });
  const rows = html.match(/<tr[^>]*data-testid="device-row".*?<\/tr>/g) ?? [];
  assert.equal(rows.length, 2);
  assert.match(rows[0], /보고 지연.*data-testid="report-suspended-row">관리 보고 정지/);
  assert.ok(rows[0].includes(`dateTime="${device.lastReportAt}"`));
  assert.doesNotMatch(rows[1], /report-suspended-row|관리 보고 정지/);
});

test("보고 상태 필터는 같은 상태를 다시 누르면 해제되고 다른 조건을 유지한다", () => {
  const search = { ...filters, q: "현장", group: group.id };
  const delayed = toggleReportFilter(search, "delayed");
  assert.deepEqual(delayed, { ...search, status: "delayed" });
  assert.deepEqual(toggleReportFilter(delayed, "delayed"), search);
  assert.deepEqual(toggleReportFilter(delayed, null), search);
});

test("사업장 변경은 호환되는 그룹만 유지한다", () => {
  const grouped = { ...filters, group: group.id };
  assert.deepEqual(changeSite(grouped, site.id, props.scope), { ...grouped, site: site.id });
  assert.deepEqual(changeSite(grouped, "west", props.scope), { ...filters, site: "west" });
  assert.deepEqual(changeSite({ ...grouped, site: site.id }, null, props.scope), grouped);
});

test("한글 조합 중 검색을 유보하고 조합 종료 후 중복 값을 전송하지 않는다", () => {
  assert.equal(pendingSearch("ㅎ", true, ""), null);
  assert.equal(pendingSearch("한", true, ""), null);
  assert.equal(pendingSearch("한", false, ""), "한");
  assert.equal(pendingSearch("한", false, "한"), null);
  assert.equal(pendingSearch("", false, "한"), "");
});

test("정렬 열을 바꾸거나 방향을 반전한다", () => {
  assert.deepEqual(nextSort(filters.sort, "lastReportAt"), { by: "lastReportAt", direction: "asc" });
  const nameSort = nextSort(filters.sort, "name");
  assert.deepEqual(nameSort, { by: "name", direction: "asc" });
  assert.deepEqual(nextSort(nameSort, "lastReportAt"), { by: "lastReportAt", direction: "desc" });
});

test("선택 상태는 현재 페이지의 설치본 ID만 사용한다", () => {
  assert.deepEqual(pageSelection(page.items, [device.id, "other-page"]), { count: 1, all: false, mixed: true });
  assert.deepEqual(pageSelection(page.items, [device.id, "device-002"]), { count: 2, all: true, mixed: false });
  assert.deepEqual(pageSelection([], [device.id]), { count: 0, all: false, mixed: false });
});

test("전체 선택 수와 현재 페이지 선택 수를 구분한다", () => {
  const html = render({
    selection: { ...props.selection, ids: [], totalSelected: 100, onSelectAll: noop, onClear: noop },
  });
  assert.match(html, /data-testid="selection-total">전체 100대 선택/);
  assert.match(html, /현재 페이지에서 0대 선택/);
  assert.match(html, /data-testid="select-results">검색 결과 전체 선택/);
  assert.match(html, /data-testid="clear-selection">전체 선택 해제/);
});

test("수동 선택만 지원해도 다른 페이지의 선택을 모두 해제할 수 있다", () => {
  const html = render({
    selection: { ...props.selection, ids: [], totalSelected: 1, onClear: noop, onCancel: noop, collecting: true },
  });
  assert.match(html, /data-testid="clear-selection">전체 선택 해제/);
  assert.doesNotMatch(html, /data-testid="(?:select-results|cancel-selection)"|검색 결과를 선택하는 중/);
  assert.match(html, /aria-label="현재 페이지 전체 선택"/);
});

test("전체 선택과 선택 해제를 모두 사용할 수 없으면 동작 그룹을 숨긴다", () => {
  for (const selection of [props.selection, { ...props.selection, ids: [], totalSelected: 0, onClear: noop }]) {
    const html = render({ selection });
    assert.doesNotMatch(html, /aria-label="검색 결과 선택"|data-testid="(?:select-results|clear-selection|cancel-selection)"/);
  }
});

test("수집 중에는 중복 요청을 막고 취소를 제공하며 실패 뒤 재시도할 수 있다", () => {
  const selection = { ...props.selection, onSelectAll: noop, onCancel: noop };
  const collecting = render({ selection: { ...selection, collecting: true } });
  assert.match(collecting, /data-testid="select-results"[^>]*disabled/);
  assert.match(collecting, /data-testid="cancel-selection">전체 선택 취소/);
  assert.match(collecting, /role="status"><span>검색 결과를 선택하는 중입니다/);

  const failed = render({ selection: { ...selection, message: "전체 선택에 실패했습니다. 다시 시도해 주세요." } });
  assert.match(failed, /role="status"><span>전체 선택에 실패했습니다/);
  assert.doesNotMatch(failed, /cancel-selection|data-testid="select-results"[^>]*disabled/);
});

test("검색 결과가 1~2,000대일 때만 전체 선택을 제공한다", () => {
  for (const total of [0, 1, 2_000, 2_001]) {
    const html = render({
      page: { kind: "ready", data: { ...page, total }, refreshing: false },
      selection: { ...props.selection, onSelectAll: noop, onClear: noop },
    });
    assert.equal(html.includes('data-testid="select-results"'), total > 0 && total <= 2_000);
    assert.equal(html.includes("검색 범위를 좁혀 주세요"), total > 2_000);
    assert.match(html, /data-testid="clear-selection"/);
  }
});

test("등록과 설치 예정 건수를 구분하고 동명 기기 버튼과 페이지 이동을 제공한다", () => {
  const html = render();
  assert.match(html, /등록 <strong>1,212<\/strong>대/);
  assert.match(html, /설치 예정 <strong>20<\/strong>대/);
  assert.match(html, /조회 결과 <strong>100<\/strong>대/);
  assert.match(html, /data-testid="status-delayed" aria-pressed="true"/);
  assert.match(html, /data-testid="search"/);
  assert.equal([...html.matchAll(/data-testid="device-row"/g)].length, 2);
  assert.match(html, /data-testid="open-device" aria-label="현장 단말 \(device-001\) 상세 열기"/);
  assert.match(html, /data-testid="open-device" aria-label="현장 단말 \(device-002\) 상세 열기"/);
  assert.match(html, /data-testid="previous"[^>]*disabled/);
  assert.doesNotMatch(html, /data-testid="next"[^>]*disabled/);
  assert.match(html, /aria-sort="descending"/);

  const second = render({
    page: { kind: "ready", data: { ...page, nextCursor: null }, refreshing: false },
    pagination: { ...props.pagination, number: 2, hasPrevious: true },
  });
  assert.doesNotMatch(second, /data-testid="previous"[^>]*disabled/);
  assert.match(second, /data-testid="next"[^>]*disabled/);
  assert.match(second, /aria-current="page">2 페이지/);
});

test("혼합 목록에서 현재 정상, 마지막 확인 정상, 판정 보류를 행별로 구분한다", () => {
  const lastConfirmedAt = "2026-12-27T00:29:00.000Z";
  const current = { ...device, id: "current", site: props.scope.sites[1], group: null, reportState: "normal" } as const;
  const frozen = { ...device, id: "frozen", reportState: "normal" } as const;
  const pending = { ...device, id: "pending", reportState: "pending", lastReportAt: page.asOf, version: "2.0.0" } as const;
  const mixed = { ...page, collection: [{ site, lastConfirmedAt }], items: [current, frozen, pending] };
  const html = render({ filters, page: { kind: "ready", data: mixed, refreshing: false } });
  const [currentRow, frozenRow, pendingRow] = html.match(/<tr[^>]*data-testid="device-row"[^>]*>.*?<\/tr>/g) ?? [];
  assert.ok(currentRow);
  assert.match(currentRow, /rm-list-pill rm-list-normal[^>]*>.*보고 정상/);
  assert.doesNotMatch(currentRow, /마지막 확인 상태|수집 장애|판정 보류/);
  assert.match(frozenRow, /마지막 확인 상태.*rm-list-pill rm-list-frozen[^>]*>.*보고 정상/);
  assert.match(pendingRow, /수집 장애.*rm-list-pill rm-list-pending[^>]*>.*판정 보류/);
  assert.doesNotMatch(pendingRow, /마지막 확인 상태|보고 정상/);
  assert.match(pendingRow, /2\.0\.0.*dateTime="2026-12-27T00:32:00\.000Z"/i);
  assert.match(html, /동부 사업장 · 마지막 확인 <time dateTime="2026-12-27T00:29:00\.000Z"/i);
  assert.match(html, /조회 결과 <strong>100<\/strong>대/);
});

test("검색 결과가 없어도 범위 내 수집 장애를 표시한다", () => {
  const html = render({
    filters: { ...filters, q: "검색 결과 없음" },
    page: {
      kind: "ready", refreshing: false,
      data: { ...page, items: [], total: 0, nextCursor: null, collection: [{ site, lastConfirmedAt: null }] },
    },
  });
  assert.match(html, /동부 사업장 · 마지막 확인 기록 없음/);
  assert.match(html, /조건에 맞는 클라이언트가 없습니다/);
  assert.doesNotMatch(html, /data-testid="device-row"/);
  assert.doesNotMatch(html, /data-testid="site-diagnostics"/);
});

const diagnosticSites = [
  site, { ...site, id: "same-name" },
  ...Array.from({ length: 4 }, (_, index) => ({ id: `site-${index}`, label: `사업장 ${index}` })),
];
const diagnostics: readonly SiteDiagnostic[] = diagnosticSites.map((site, index) => index < 2
  ? {
    site, cause: "collection-outage", registered: 20, affected: 20,
    delayed: null, longUnreported: null, neverReported: null,
    lastConfirmedAt: index === 0 ? page.asOf : null,
  }
  : {
    site, cause: "report-delay", registered: 10, affected: 6,
    delayed: 3, longUnreported: 2, neverReported: 1, lastConfirmedAt: null,
  });
const diagnosticScope = { ...props.scope, sites: diagnosticSites };
const diagnosticPage = {
  kind: "ready", refreshing: false, data: { ...page, siteDiagnostics: diagnostics },
} as const;

test("사업장 진단은 접힌 상태로 합계를 표시하고 펼치면 첫 5개 및 추가 버튼을 제공한다", () => {
  const html = render({ scope: diagnosticScope, page: diagnosticPage });
  assert.match(html, /<details class="rm-site-diagnostics" data-testid="site-diagnostics">/);
  assert.match(html, /<summary data-testid="toggle-diagnostics">/);
  assert.match(html, /영향 사업장 6곳 · 영향 기기 64대/);
  assert.match(html, /보고 상태 필터 제외/);
  assert.deepEqual(
    [...html.matchAll(/data-testid="diagnostic-site" data-site-id="([^"]+)"/g)].map(match => match[1]),
    diagnosticSites.slice(0, 5).map(site => site.id),
  );
  assert.match(html, /동부 사업장 \(east\).*동부 사업장 \(same-name\)/);
  assert.match(html, /수집 장애 · 영향 기기 20대.*<time dateTime="2026-12-27T00:32:00.000Z"/i);
  assert.match(html, /최근 확인 기록 없음/);
  assert.match(html, /보고 지연 3대 · 장기 미보고 2대 · 최초 미보고 1대/);
  assert.match(html, /수집 상태와 최근 확인 시각을 운영 담당자에게 확인하세요/);
  assert.match(html, /개별 클라이언트의 마지막 보고 시각과 최근 보고 기록을 확인하세요/);
  assert.match(html, /data-testid="more-diagnostics"/);
});

test("관리 보고 모드와 진단 제외 안내는 지원 서버에서만 표시한다", () => {
  const legacy = render({ scope: diagnosticScope, page: diagnosticPage });
  assert.doesNotMatch(legacy, /report-mode-filter|관리 보고 정지 기기 제외/);
  const html = render({
    scope: diagnosticScope,
    filters: { ...filters, reportMode: "suspended" },
    page: { ...diagnosticPage, data: {
      ...diagnosticPage.data, reportModeCounts: { accepting: 1200, suspended: 1 },
      items: [{ ...device, reportSuspended: true }],
    } },
  });
  assert.match(html, /data-testid="report-mode-filter"/);
  assert.match(html, /관리 보고 전체 \(1,201대\)/);
  assert.match(html, /수락 중 \(1,200대\)/);
  assert.match(html, /value="suspended" selected="">정지 \(1대\)/);
  assert.match(html, /data-testid="report-suspended-row">관리 보고 정지/);
  assert.match(html, /보고 상태 필터 제외 · 관리 보고 정지 기기 제외/);
  assert.match(html, /조건 초기화/);
  assert.equal(clientQuery({ ...filters, reportMode: "suspended" }, null, 50).reportMode, "suspended");
  assert.equal(Object.hasOwn(clientQuery({ ...filters, reportMode: null }, null, 50), "reportMode"), false);
});

test("별도 진단이 없거나 조회가 완료되지 않으면 사업장 진단을 숨긴다", () => {
  const states: ManagementHomeProps["page"][] = [
    props.page,
    { ...diagnosticPage, data: { ...page, siteDiagnostics: [] } },
    { ...diagnosticPage, refreshing: true },
    { kind: "loading" },
    { kind: "error", error: { status: 503, code: "unavailable" } },
    { kind: "error", error: { status: 401, code: "unauthenticated" } },
    { kind: "error", error: { status: 403, code: "forbidden" } },
    { kind: "error", error: { status: 403, code: "no-membership" } },
    { kind: "error", error: { status: 400, code: "cursor-expired" } },
  ];
  for (const page of states) {
    assert.doesNotMatch(render({ scope: diagnosticScope, page }), /data-testid="site-diagnostics"|영향 기기 64대/);
  }
});

test("권한 범위에서 사라진 사업장은 진단 목록과 합계에서 즉시 사라진다", () => {
  const html = render({ scope: { ...diagnosticScope, sites: [site] }, page: diagnosticPage });
  assert.match(html, /영향 사업장 1곳 · 영향 기기 20대/);
  assert.match(html, /data-testid="diagnostic-site" data-site-id="east"/);
  assert.doesNotMatch(html, /data-site-id="same-name"|data-testid="more-diagnostics"/);
});

test("사업장 전체 확인은 리뷰 기능이 제공된 목록에서만 연다", () => {
  const overrides = { scope: diagnosticScope, page: diagnosticPage };
  const review = /data-testid="(?:open-site-review|site-review|acknowledge-site|claim-site|reload-site-review)"/g;
  assert.equal(render(overrides).match(review), null);
  const html = render({
    ...overrides,
    siteReview: {
      inventory: {
        async getSiteReview() { throw new Error("render must not query"); },
        async reviewSite() { throw new Error("render must not write"); },
      },
      scopeRevision: page.scopeRevision,
      onAccessError: noop,
    },
  });
  assert.deepEqual(html.match(review), Array(5).fill('data-testid="open-site-review"'));
  assert.match(html, /aria-expanded="false"[^>]*>사업장 전체 확인/);
});

test("조회 실패는 재시도를 제공한다", () => {
  const unavailable = render({ page: { kind: "error", error: { status: 503, code: "unavailable" } } });
  assert.match(unavailable, /목록을 불러오지 못했습니다/);
  assert.match(unavailable, /data-testid="retry-list"/);
  assert.doesNotMatch(unavailable, /조회 결과|설치 예정/);

  assert.match(unavailable, /data-testid="search"/);
});

for (const [error, message] of [
  [{ status: 401, code: "unauthenticated" }, /로그인이 필요합니다/],
  [{ status: 403, code: "forbidden" }, /조회 권한이 없습니다/],
  [{ status: 403, code: "no-membership" }, /배정된 조직이 없습니다/],
] as const) {
  test(`${error.status} ${error.code} 응답은 기존 조회 조건과 사용자 정보를 숨긴다`, () => {
    const query = { ...filters, site: site.id, group: group.id, q: "비공개 검색어" };
    const html = render({ filters: query, page: { kind: "error", error } });
    assert.match(html, message);
    assert.doesNotMatch(html, /<input|<select|<button|클라이언트 검색 조건|device-row/);
    for (const value of [site.id, site.label, group.id, group.label, query.q, device.name, device.owner!]) {
      assert.ok(!html.includes(value), `unexpected value: ${value}`);
    }
  });
}

test("최초 등록 없음과 조건에 맞는 결과 없음을 구분한다", () => {
  const empty = {
    ...page, items: [], nextCursor: null, total: 0,
    counts: { normal: 0, delayed: 0, "long-unreported": 0, "never-reported": 0, pending: 0 },
  };
  const emptyPage = { kind: "ready", data: empty, refreshing: false } as const;
  assert.match(render({ filters, page: emptyPage }), /등록된 클라이언트가 없습니다/);
  const filtered = render({ filters: { ...filters, q: "검색어" }, page: emptyPage });
  assert.match(filtered, /조건에 맞는 클라이언트가 없습니다/);
  assert.match(filtered, /조건 초기화/);
});

test("optional version controls are hidden for legacy preview responses", () => {
  const html = render();
  assert.match(html, /보고 버전/);
  assert.doesNotMatch(html, /설치 버전|data-testid="version-(?:state-filter|target)"/);
});

test("기능 변경은 상태를 초기화하고 나머지 조건을 유지한다", () => {
  const search = { ...filters, q: "현장", feature: "core.host", featureStatus: "not-applicable" } as const;
  const terminal = changeFeature(search, "terminal");
  assert.deepEqual(terminal, { ...search, feature: "terminal", featureStatus: null });
  assert.deepEqual(clientQuery(terminal, null, 50), { ...filters, q: "현장", feature: "terminal", cursor: null, limit: 50 });
  assert.deepEqual(clientQuery(changeFeature(search, null), null, 50), { ...filters, q: "현장", cursor: null, limit: 50 });
  assert.equal(clientQuery(search, null, 50).featureStatus, "not-applicable");
});

test("지원 신호가 있는 목록에서만 기능 필터를 표시한다", () => {
  assert.doesNotMatch(render(), /data-testid="feature-(?:status-)?filter"/);
  const html = render({ page: { kind: "ready", data: { ...page, featureFilters: true }, refreshing: false } });
  assert.match(html, /data-testid="feature-filter"><option value="" selected="">전체 기능/);
  assert.match(html, /value="terminal">터미널.*value="clipboard.text-image">.*value="core.host">/);
  assert.match(html, /data-testid="feature-status-filter" disabled=""><option value="" selected="">/);
});

test("기능 보고 사유별 범위 집계와 행별 미보고를 표시한다", () => {
  const data: ClientPage = {
    ...page,
    planned: 0,
    featureFilters: true,
    featureCounts: {
      available: 12, "not-included": 4, "policy-blocked": 3, "permission-required": 2,
      "not-applicable": 0, unknown: 7,
    },
    items: [
      { ...device, featureReport: { id: "terminal", status: "available" } },
      { ...device, id: "device-002", featureReport: { id: "terminal", status: "unknown" } },
    ],
  };
  const featurePage = { kind: "ready", data, refreshing: false } as const;
  const html = render({ filters: { ...filters, feature: "terminal" }, page: featurePage });
  assert.match(html, /사용 가능으로 보고됨 \(12\).*빌드 미포함 \(4\).*정책 차단 \(3\).*현장 권한 필요 \(2\).*미보고 \(7\)/);
  assert.doesNotMatch(html, /value="not-applicable"/);
  assert.match(html, /data-testid="feature-report">터미널 · 사용 가능으로 보고됨.*data-testid="feature-report">터미널 · 미보고/);
  assert.match(html, /마지막 보고 기준이며 현재 실행 승인 여부와 무관합니다/);
  assert.match(html, /기능 상태 집계는 기능 상태·버전 목표·보고 상태 필터와 페이지 나누기를 적용하기 전 기준/);
  assert.match(html, /조건 초기화/);
  const host = render({
    filters: { ...filters, feature: "core.host", featureStatus: "not-applicable" },
    page: { ...featurePage, data: { ...data, items: [], total: 0 } },
  });
  assert.match(host, /value="not-applicable" selected="">해당 없음 \(0\)/);
  assert.match(host, /조건에 맞는 클라이언트가 없습니다.*조건 초기화/);
  assert.doesNotMatch(render({
    filters: { ...filters, feature: "terminal" },
    page: { ...featurePage, refreshing: true },
  }), /미보고 \(7\)/);
});

test("version filter shows scoped counts separately and reports the compact row version during an outage", () => {
  const version = "1.2.3-".padEnd(94, "x");
  const html = render({
    filters: { ...filters, versionState: "below" },
    page: { kind: "ready", refreshing: false, data: {
      ...page,
      planned: 0,
      collection: [{ site, lastConfirmedAt: null }],
      versionCounts: { below: 12, met: 320, unknown: 7, unconfigured: 2 },
      items: [{ ...device, reportState: "pending", version, versionTarget: { state: "below", target: "2.0.0" } }],
    } },
  });
  assert.match(html, /data-testid="version-state-filter".*전체 버전 상태/);
  assert.match(html, /value="below" selected="">목표 미달 \(12\)/);
  assert.match(html, /목표 충족 \(320\).*보고 없음 \(7\).*목표 미지정 \(2\)/);
  assert.match(html, /등록 <strong>1,212<\/strong>/);
  assert.match(html, /판정 보류.*data-testid="version-target">목표 미달 · 마지막 보고 기준/);
  assert.ok(html.includes(`rm-list-compact-version">보고 버전 · ${version}`));
  assert.match(html, /조건 초기화/);
});

test("조건 변경 후 로딩과 503에서는 버전 선택만 유지하고 이전 집계를 숨긴다", () => {
  const renderFilter = (site: string, page: ManagementHomeProps["page"], previouslyAvailable: boolean) =>
    renderToStaticMarkup(createElement(VersionStateFilter, {
      filters: { ...filters, site, versionState: "below" }, page, previouslyAvailable, onFiltersChange: noop,
    }));
  const ready = (below: number) => ({
    kind: "ready", refreshing: false,
    data: { ...page, versionCounts: { below, met: 320, unknown: 7, unconfigured: 2 } },
  } as const);
  assert.match(renderFilter("east", ready(12), false), /목표 미달 \(12\)/);
  for (const state of [
    { kind: "loading" },
    { kind: "error", error: { status: 503, code: "unavailable" } },
  ] as const) {
    const html = renderFilter("west", state, true);
    assert.match(html, /value="below" selected="">목표 미달<\/option>/);
    assert.doesNotMatch(html, /disabled|\(\d/);
  }
  assert.match(renderFilter("west", ready(0), true), /목표 미달 \(0\)/);
  assert.equal(renderFilter("west", props.page, true), "");
});

test("adds receipt context only for the selected feature report", () => {
  const row: DeviceRow = {
    ...device,
    reportState: "normal",
    featureReport: { id: "terminal", status: "available" },
  };
  const renderFeature = (feature: ClientFilters["feature"]) => render({
    filters: { ...filters, feature },
    page: { kind: "ready", refreshing: false, data: { ...page, featureFilters: true, items: [row] } },
  });

  assert.match(renderFeature("terminal"),
    /data-testid="feature-report">터미널 · 사용 가능으로 보고됨<\/[^>]+><[^>]*data-testid="feature-context"[^>]*>[^<]*마지막 보고 기준/);
  for (const feature of ["core.host", null] as const) {
    assert.doesNotMatch(renderFeature(feature), /data-testid="feature-(?:report|context)"/);
  }
});

test("qualifies the selected feature by receipt, suspension, collection site and report state", () => {
  const outage = { site, lastConfirmedAt: page.asOf };
  const otherOutage = { ...outage, site: { id: "west", label: "서부 사업장" } };
  const cases: readonly {
    row: Partial<DeviceRow>;
    collection: ClientPage["collection"];
    expected: RegExp;
  }[] = [
    { row: { lastReportAt: null, reportSuspended: true }, collection: [outage], expected: /수신 기록 없음/ },
    { row: { reportSuspended: true }, collection: [outage], expected: /보고 정지/ },
    { row: {}, collection: [outage], expected: /수집 장애/ },
    { row: { reportState: "pending" }, collection: [], expected: /판정 보류/ },
    { row: {}, collection: [otherOutage], expected: /보고 지연/ },
    { row: { reportState: "long-unreported" }, collection: [], expected: /장기 미보고/ },
  ];

  for (const { row, collection, expected } of cases) {
    const html = render({
      filters: { ...filters, feature: "terminal" },
      page: {
        kind: "ready", refreshing: false, data: {
          ...page, featureFilters: true, collection,
          items: [{ ...device, ...row, featureReport: { id: "terminal", status: "available" } }],
        },
      },
    });
    const context = html.match(/data-testid="feature-context"[^>]*>(.*?)<\/[^>]+>/)?.[1] ?? "";
    assert.match(context, expected);
    const label = row.lastReportAt === null ? "미보고" : "사용 가능으로 보고됨";
    assert.ok(html.includes(`data-testid="feature-report">터미널 · ${label}</`));
  }
});

test("puts the reported controller role in context while preserving the host status label", () => {
  for (const lastReportAt of [device.lastReportAt, null]) {
    const html = render({
      filters: { ...filters, feature: "core.host" },
      page: {
        kind: "ready", refreshing: false, data: {
          ...page, featureFilters: true,
          items: [{
            ...device, lastReportAt, reportState: lastReportAt === null ? "never-reported" : "normal",
            featureReport: { id: "core.host", status: "not-applicable" },
          }],
        },
      },
    });
    const label = lastReportAt === null ? "미보고" : "해당 없음";
    assert.ok(html.includes(`data-testid="feature-report">호스트 · ${label}</`));
    const context = html.match(/data-testid="feature-context"[^>]*>(.*?)<\/[^>]+>/)?.[1] ?? "";
    if (lastReportAt === null) {
      assert.match(context, /수신 기록 없음/);
      assert.doesNotMatch(context, /제어 전용/);
    } else {
      assert.match(context, /제어 전용으로 보고됨/);
      assert.match(context, /마지막 보고 기준/);
    }
  }
});
