import assert from "node:assert/strict";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer } from "vite";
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

test("list renders the eight policy options and report limitations only with policy access", () => {
  const noop = () => {};
  const props: ManagementHomeProps = {
    filters: active,
    scope: { sites: [row.site], groups: [], os: [] },
    page: { kind: "loading" },
    pagination: { number: 1, hasPrevious: false, onPrevious: noop, onNext: noop },
    selection: { ids: [], onToggle: noop, onTogglePage: noop },
    activeDeviceId: null,
    onFiltersChange: noop, onResetFilters: noop, onOpenDevice: noop,
    onRetry: noop, onRegisterHeading: noop, onRegisterRow: noop,
  };
  const render = (policyAvailable: boolean) =>
    renderToStaticMarkup(createElement(ManagementHome, { ...props, policyAvailable }));
  const allowed = render(true);
  assert.match(allowed, /data-testid="policy-report-filter"/);
  assert.match(allowed, /전체 정책 보고/);
  assert.match(allowed, /정책 발행·집행을 증명하지 않습니다/);
  assert.match(allowed, /미확인은 현재 유효한 보고값을 확인할 수 없는 상태/);
  for (const report of POLICY_REPORTS) assert.ok(allowed.includes(`value="${report}"`));
  assert.doesNotMatch(render(false), /policy-report-filter|terminal:allow/);
});
