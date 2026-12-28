import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer, type ViteDevServer } from "vite";
import { inventory } from "../../management/inventory.ts";
import { MAX_PAGE_SIZE, POLICY_UNAVAILABLE } from "../../src/components/management/contracts.ts";
import type { ClientFilters, ClientPage, DeviceRow, PolicyReport } from "../../src/components/management/contracts.ts";
import { deviceGuidance } from "../../src/components/management/device-guidance.ts";
import { collectSelection, shouldClearPolicySelection } from "../../src/components/management/querySelection.ts";

const cases = [
  ["terminal:same", "터미널", "일치"],
  ["terminal:different", "터미널", "차이"],
  ["terminal:unverified", "터미널", "미확인"],
  ["clipboard.text-image:same", "클립보드", "일치"],
  ["clipboard.text-image:different", "클립보드", "차이"],
  ["clipboard.text-image:unverified", "클립보드", "미확인"],
] as const satisfies readonly (readonly [PolicyReport, string, string])[];

const request = { scopeRevision: "synthetic-revision", signal: new AbortController().signal };
const filters: ClientFilters = {
  q: "", site: "east", group: null, os: null, status: null,
  assignmentGap: "group", sort: { by: "name", direction: "asc" },
};
const row: DeviceRow = {
  id: "pc1", editVersion: "v1", name: "Synthetic PC", alias: null, site: { id: "east", label: "East" },
  group: null, owner: null, os: "macos", version: "1.0.0", reportState: "normal",
  lastReportAt: "2026-12-28T00:00:00.000Z",
};

function page(policyReport: PolicyReport): ClientPage {
  return {
    asOf: "2026-12-28T00:00:00.000Z", scopeRevision: request.scopeRevision, collection: [],
    counts: { normal: 1, delayed: 0, "long-unreported": 0, "never-reported": 0, pending: 0 },
    total: 1, planned: 0, items: [{ ...row, policyReport }], nextCursor: null,
    policyReport, selectionCursor: "origin+/=", assignmentGap: "group",
  };
}

let vite: ViteDevServer | undefined;
let ManagementHome: typeof import("../../src/components/management/ManagementHome.tsx").ManagementHome;

before(async () => {
  vite = await createServer({
    root: fileURLToPath(new URL("../../", import.meta.url)),
    configFile: false,
    plugins: [react()],
    appType: "custom",
    server: { middlewareMode: true, ws: false, watch: null },
    optimizeDeps: { noDiscovery: true, include: [] },
  });
  ({ ManagementHome } = await vite.ssrLoadModule("/src/components/management/ManagementHome.tsx"));
});
after(async () => { await vite?.close(); });

for (const [policyReport, module, status] of cases) {
  test(`renders normal-device policy guidance and report for ${policyReport}`, () => {
    const data = page(policyReport);
    const guidance = deviceGuidance(data.items[0], null);
    assert.equal(guidance.area, "policy");
    assert.ok(guidance.label.trim());
    assert.ok(guidance.detail.includes(module));
    assert.ok(guidance.detail.includes(status));
    const noop = () => {};
    const html = renderToStaticMarkup(createElement(ManagementHome, {
      filters: { ...filters, policyReport },
      scope: { sites: [row.site], groups: [], os: [] },
      page: { kind: "ready", data, refreshing: false },
      policyAvailable: true,
      pagination: { number: 1, hasPrevious: false, onPrevious: noop, onNext: noop },
      selection: { ids: [], onToggle: noop, onTogglePage: noop },
      activeDeviceId: row.id,
      onFiltersChange: noop,
      onResetFilters: noop,
      onOpenDevice: noop,
      onRetry: noop,
      onRegisterHeading: noop,
      onRegisterRow: noop,
    }));
    assert.ok(html.includes(`data-testid="device-next-step">${guidance.label}</span>`));
    const badge = html.match(/data-testid="device-policy-report">([^<]*)<\/span>/)?.[1];
    assert.ok(badge, html);
    assert.ok(badge.includes(module), html);
    assert.ok(badge.includes(status), badge);
  });

  test(`collects from the displayed snapshot and clears selection on expiration for ${policyReport}`, async t => {
    const active = { ...filters, policyReport };
    const origin = page(policyReport);
    const rows = Array.from({ length: MAX_PAGE_SIZE + 1 }, (_, i) => ({ ...row, id: `pc-${i}`, policyReport }));
    const display = {
      ...origin, items: rows.slice(0, 25), total: rows.length, nextCursor: "display-next",
      counts: { ...origin.counts, normal: rows.length },
    };
    const first = { ...display, items: rows.slice(0, MAX_PAGE_SIZE), nextCursor: "selection-next+/=" };
    const last = { ...display, items: rows.slice(MAX_PAGE_SIZE), nextCursor: null };
    const expired = { status: 400, code: "cursor-expired" } as const;
    let outcome: "valid" | "expired" | "drifted" = "valid";
    const fetch = t.mock.method(globalThis, "fetch", async (input: string) => {
      const params = new URL(input, "https://rete.invalid").searchParams;
      assert.deepEqual(Object.fromEntries(params), {
        q: "", site: "east", assignmentGap: "group", policyReport, sort: "name", direction: "asc",
        limit: String(MAX_PAGE_SIZE), cursor: params.get("cursor"),
      });
      if (params.get("cursor") === origin.selectionCursor) return Response.json(first);
      assert.equal(params.get("cursor"), first.nextCursor);
      if (outcome === "expired") return Response.json({ code: expired.code }, { status: expired.status });
      return Response.json(outcome === "drifted" ? { ...last, selectionCursor: "changed" } : last);
    });
    assert.deepEqual(await collectSelection(inventory, active, request, display), { ok: true, data: rows });
    assert.equal(fetch.mock.callCount(), 2);
    outcome = "expired";
    const result = await collectSelection(inventory, active, request, display);
    assert.deepEqual(result, { ok: false, error: expired });
    assert.ok(!result.ok && shouldClearPolicySelection({ ...filters, assignmentGap: null, policyReport }, result.error));
    assert.equal(fetch.mock.callCount(), 4);
    outcome = "drifted";
    assert.deepEqual(await collectSelection(inventory, active, request, display), POLICY_UNAVAILABLE);
    assert.equal(fetch.mock.callCount(), 6);
    assert.deepEqual(await collectSelection(inventory, active, request), POLICY_UNAVAILABLE);
    assert.equal(fetch.mock.callCount(), 6);
  });
}
