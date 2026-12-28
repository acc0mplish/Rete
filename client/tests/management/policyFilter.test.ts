import assert from "node:assert/strict";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer } from "vite";
import { inventory as liveInventory } from "../../management/inventory.ts";
import { DEFAULT_PAGE_SIZE, POLICY_REPORTS, POLICY_UNAVAILABLE, clientQuery } from "../../src/components/management/contracts.ts";
import type {
  ClientFilters, ClientPage, DeviceRow, Inventory, LiveInventoryRequest, ManagementHomeProps,
} from "../../src/components/management/contracts.ts";
import {
  collectSelection, policyFilterBlocked, shouldClearPolicySelection, validatePolicyPage,
} from "../../src/components/management/querySelection.ts";

const filters: ClientFilters = {
  q: "", site: null, group: null, os: null, status: null, sort: { by: "name", direction: "asc" },
};
const active = { ...filters, policyReport: "terminal:allow" } as const;
const changeLabels = {
  "terminal:lower": "터미널 · 버전 하락",
  "terminal:changed": "터미널 · 동일 버전 유효값 변경",
  "terminal:incomparable": "터미널 · 비교 불가",
  "clipboard.text-image:lower": "클립보드 · 버전 하락",
  "clipboard.text-image:changed": "클립보드 · 동일 버전 유효값 변경",
  "clipboard.text-image:incomparable": "클립보드 · 비교 불가",
} as const;
const changeReports = Object.keys(changeLabels) as (keyof typeof changeLabels)[];
const scopeRevision = "revision-1";
const row: DeviceRow = {
  id: "a", name: "단말 A", editVersion: "v1", alias: null, owner: null, group: null,
  site: { id: "east", label: "동부" }, os: "linux", version: "1", lastReportAt: null,
  reportState: "never-reported", policyReport: active.policyReport,
};
const first: ClientPage = {
  items: [row], total: 2, nextCursor: "next", scopeRevision, asOf: "2026-12-27T00:00:00Z",
  collection: [], planned: 0, policyReport: active.policyReport,
  counts: { normal: 0, delayed: 0, "long-unreported": 0, "never-reported": 2, pending: 0 },
};

test("ordinary list validation rejects missing and unsolicited policy metadata and clears selection", () => {
  const valid = { ok: true, data: first } as const;
  assert.equal(validatePolicyPage(active, valid), valid);
  assert.equal(validatePolicyPage(active, { ok: true, data: { ...first, policyReport: undefined } }), POLICY_UNAVAILABLE);
  assert.equal(validatePolicyPage(filters, valid), POLICY_UNAVAILABLE);
  assert.equal(validatePolicyPage(filters, { ok: true, data: { ...first, policyReport: undefined } }), POLICY_UNAVAILABLE);
  assert.equal(shouldClearPolicySelection(filters, POLICY_UNAVAILABLE.error), true);
  const unavailable = { status: 503, code: "unavailable" } as const;
  assert.equal(shouldClearPolicySelection(active, unavailable), true);
  assert.equal(shouldClearPolicySelection(filters, unavailable), false);
});

test("select all rejects a policy mismatch on a later page without returning partial selection", async () => {
  const cursors: (string | null)[] = [];
  const inventory: Inventory<LiveInventoryRequest> = {
    async listClients(query) {
      cursors.push(query.cursor);
      assert.equal(query.policyReport, active.policyReport);
      return { ok: true, data: query.cursor === null ? first : {
        ...first, nextCursor: null, items: [{ ...row, id: "b", policyReport: "terminal:deny" }],
      } };
    },
    async getSession() { assert.fail("Unexpected getSession"); },
    async getDevice() { assert.fail("Unexpected getDevice"); },
  };
  const result = await collectSelection(inventory, active, { scopeRevision });
  assert.deepEqual(cursors, [null, "next"]);
  assert.equal(result, POLICY_UNAVAILABLE);
  assert.equal(shouldClearPolicySelection(active, POLICY_UNAVAILABLE.error), true);
});

test("permission loss blocks the filtered request until filters and cursor are reset", () => {
  assert.equal(policyFilterBlocked(active, true), false);
  assert.equal(policyFilterBlocked(active, false), true);
  const reset = { ...active, policyReport: null };
  assert.equal(policyFilterBlocked(reset, false), false);
  assert.deepEqual(clientQuery(reset, null, DEFAULT_PAGE_SIZE), clientQuery(filters, null, DEFAULT_PAGE_SIZE));
});

test("select all sends every change filter and preserves the active site across pages", async t => {
  let policyReport: (typeof changeReports)[number];
  const fetch = t.mock.method(globalThis, "fetch", async (input: string) => {
    const url = new URL(input, "https://rete.invalid");
    assert.equal(url.pathname, "/api/management/clients");
    assert.equal(url.searchParams.get("policyReport"), policyReport);
    assert.equal(url.searchParams.get("site"), row.site.id);
    const next = url.searchParams.get("cursor");
    return Response.json({
      ...first, policyReport,
      items: [{ ...row, id: next === null ? "a" : "b", policyReport }],
      nextCursor: next === null ? "next" : null,
    });
  });
  for (const report of changeReports) {
    policyReport = report;
    fetch.mock.resetCalls();
    const result = await collectSelection(liveInventory, { ...filters, site: row.site.id, policyReport }, { scopeRevision });
    assert.deepEqual(result, {
      ok: true, data: [{ ...row, policyReport }, { ...row, id: "b", policyReport }],
    });
    assert.deepEqual(fetch.mock.calls.map(({ arguments: [input] }) =>
      new URL(input instanceof Request ? input.url : input, "https://rete.invalid").searchParams.get("cursor")), [null, "next"]);
  }
});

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

test("list renders fourteen policy options and report limitations only with policy access", () => {
  const noop = () => {};
  const props: ManagementHomeProps = {
    filters,
    scope: { sites: [row.site], groups: [], os: [] },
    page: { kind: "loading" },
    pagination: { number: 1, hasPrevious: false, onPrevious: noop, onNext: noop },
    selection: { ids: [], onToggle: noop, onTogglePage: noop },
    activeDeviceId: null,
    onFiltersChange: noop, onResetFilters: noop, onOpenDevice: noop,
    onRetry: noop, onRegisterHeading: noop, onRegisterRow: noop,
  };
  const render = (policyAvailable: boolean, policyReport: ClientFilters["policyReport"] = null) =>
    renderToStaticMarkup(createElement(ManagementHome, { ...props, policyAvailable, filters: { ...filters, policyReport } }));
  const allowed = render(true);
  assert.match(allowed, /data-testid="policy-report-filter"/);
  assert.match(allowed, /전체 정책 보고/);
  assert.match(allowed, /정책 발행·집행을 증명하지 않습니다/);
  assert.match(allowed, /미확인은 현재 유효한 보고값을 확인할 수 없는 상태/);
  const hints = {
    lower: "직전 보고보다 버전이 낮으면 유효값이 같아도 포함",
    changed: "직전 보고와 버전은 같고 유효값만 달라졌습니다",
    incomparable: "보고 부족·값 누락·순번 단절·수신 시각 역전",
  };
  for (const report of [null, ...POLICY_REPORTS]) {
    const html = render(true, report);
    assert.ok(html.includes(`value="${report ?? ""}" selected=""`));
    for (const [condition, hint] of Object.entries(hints)) {
      assert.equal(html.includes(hint), report?.endsWith(`:${condition}`) ?? false, String(report));
    }
  }
  const select = allowed.match(/<select[^>]*data-testid="policy-report-filter"[^>]*>(.*?)<\/select>/)?.[1] ?? "";
  assert.equal([...select.matchAll(/<option /g)].length, 21);
  for (const report of changeReports) assert.ok(select.includes(`>${changeLabels[report]}</option>`));
  for (const report of POLICY_REPORTS) assert.ok(allowed.includes(`value="${report}"`));
  assert.doesNotMatch(render(false, "terminal:lower"), /policy-report-filter|terminal:lower|직전 보고보다/);
});
