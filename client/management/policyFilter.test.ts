import assert from "node:assert/strict";
import { test } from "node:test";
import {
  clientQuery, isPolicyComparison, matchesPolicyPage, POLICY_REPORTS, POLICY_UNAVAILABLE,
} from "../src/components/management/contracts.ts";
import type { ClientFilters, ClientPage, PolicyReport } from "../src/components/management/contracts.ts";
import { inventory } from "./inventory.ts";

const filters: ClientFilters = {
  q: "", site: null, group: null, os: null, status: null,
  sort: { by: "name", direction: "asc" },
};
const request = { scopeRevision: "rev-1", signal: new AbortController().signal };
const row: ClientPage["items"][number] = {
  id: "pc1", name: "PC", alias: null, site: { id: "site1", label: "Site" },
  group: null, owner: null, os: "macos", version: "1.0.0", lastReportAt: null,
  reportState: "never-reported",
};
const page: ClientPage = {
  asOf: "2026-12-27T00:00:00.000Z", scopeRevision: request.scopeRevision, collection: [],
  counts: { normal: 0, delayed: 0, "long-unreported": 0, "never-reported": 1, pending: 0 },
  planned: 2, total: 1, items: [row], nextCursor: null,
};
const policyReport = "clipboard.text-image:unknown";
const filteredPage: ClientPage = { ...page, policyReport, planned: 0, items: [{ ...row, policyReport }] };

test("clientQuery omits null policy filters and matches all allowed policy reports", () => {
  assert.equal(Object.hasOwn(clientQuery({ ...filters, policyReport: null }, null, 25), "policyReport"), false);
  assert.equal(matchesPolicyPage(filters, page), true);
  for (const report of POLICY_REPORTS) {
    assert.equal(clientQuery({ ...filters, policyReport: report }, null, 25).policyReport, report);
    assert.equal(matchesPolicyPage({ policyReport: report }, {
      ...filteredPage, policyReport: report, items: [{ ...row, policyReport: report }],
      ...(isPolicyComparison(report) ? { selectionCursor: "snapshot+/=" } : {}),
    }), true);
  }
  const invalid = "terminal:approve" as PolicyReport;
  assert.equal(matchesPolicyPage({ policyReport: invalid }, {
    ...filteredPage, policyReport: invalid, items: [{ ...row, policyReport: invalid }],
  }), false);
});

test("inventory omits an unset filter and serializes a policy report with existing filters", async t => {
  let payload = page;
  const fetch = t.mock.method(globalThis, "fetch", async (_url: string) => Response.json(payload));
  for (const policyReport of [undefined, null] as const) {
    assert.deepEqual(await inventory.listClients({ ...filters, policyReport, cursor: null, limit: 25 }, request),
      { ok: true, data: page });
  }
  payload = { ...filteredPage, reportModeCounts: { accepting: 1, suspended: 0 } };
  const query = clientQuery({
    ...filters, site: "site1", os: "macos", reportMode: "accepting", policyReport,
  }, "opaque+/=", 25);
  assert.deepEqual(await inventory.listClients(query, request), { ok: true, data: payload });
  const urls = fetch.mock.calls.map(({ arguments: [input] }) =>
    new URL(input instanceof Request ? input.url : input, "https://rete.invalid"));
  assert.equal(urls[0].searchParams.has("policyReport"), false);
  assert.equal(urls[1].searchParams.has("policyReport"), false);
  assert.equal(urls[2].pathname, "/api/management/clients");
  assert.deepEqual(Object.fromEntries(urls[2].searchParams), {
    q: "", sort: "name", direction: "asc", limit: "25", site: "site1", os: "macos",
    reportMode: "accepting", policyReport, cursor: "opaque+/=",
  });
});

test("inventory rejects ignored filters, unexpected policy data and mismatches on every row", async t => {
  let payload: unknown;
  t.mock.method(globalThis, "fetch", async () => Response.json(payload));
  const query = clientQuery({ ...filters, policyReport }, null, 25);
  for (payload of [
    page,
    { ...filteredPage, policyReport: "terminal:unknown" },
    { ...filteredPage, planned: 1 },
    { ...filteredPage, items: [row] },
    { ...filteredPage, items: [null] },
    { ...filteredPage, items: [...filteredPage.items, { ...row, policyReport: "clipboard.text-image:invalid" }] },
  ]) {
    assert.deepEqual(await inventory.listClients(query, request), POLICY_UNAVAILABLE);
  }
  for (payload of [
    { ...page, policyReport },
    { ...page, policyReport: null },
    { ...page, items: [{ ...row, policyReport }] },
  ]) {
    assert.deepEqual(await inventory.listClients(clientQuery(filters, null, 25), request), POLICY_UNAVAILABLE);
  }
});
