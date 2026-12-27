import assert from "node:assert/strict";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer } from "vite";
import type {
  ClientFilters, ClientPage, DeviceRow, ManagementHomeProps,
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
  ManagementHome, toggleReportFilter, changeSite, nextSort, pendingSearch, pageSelection,
} = await vite.ssrLoadModule("/src/components/management/ManagementHome.tsx") as
  typeof import("../../src/components/management/ManagementHome.tsx");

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
