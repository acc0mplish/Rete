import assert from "node:assert/strict";
import { test } from "node:test";
import { clientQuery, POLICY_UNAVAILABLE } from "../src/components/management/contracts.ts";
import type { ClientFilters, ClientPage, PolicyReport } from "../src/components/management/contracts.ts";
import { inventory } from "./inventory.ts";

const comparisons = [
  "terminal:same", "terminal:different", "terminal:unverified",
  "clipboard.text-image:same", "clipboard.text-image:different", "clipboard.text-image:unverified",
] as const satisfies readonly PolicyReport[];

const filters: ClientFilters = {
  q: "PC", site: "east", group: "lab", os: "macos", status: null, sort: { by: "name", direction: "asc" },
};
const request = { scopeRevision: "synthetic-revision", signal: new AbortController().signal };
const row: ClientPage["items"][number] = {
  id: "pc1", name: "PC", alias: null, site: { id: "east", label: "East" },
  group: { id: "lab", label: "Lab", siteId: "east" }, owner: null,
  os: "macos", version: "1.0.0", lastReportAt: "2026-12-28T00:00:00.000Z", reportState: "normal",
};

function requestUrl(input: string | URL | Request): URL {
  return new URL(input instanceof Request ? input.url : input, "https://rete.invalid");
}

function comparisonPage(policyReport: PolicyReport): ClientPage {
  return {
    asOf: "2026-12-28T00:00:00.000Z", scopeRevision: request.scopeRevision, collection: [],
    counts: { normal: 1, delayed: 0, "long-unreported": 0, "never-reported": 0, pending: 0 },
    total: 1, planned: 0, items: [{ ...row, policyReport }], nextCursor: null,
    policyReport, selectionCursor: "snapshot+/=",
  };
}

test("adapter preserves each policy comparison and its group scope", async t => {
  let payload: ClientPage;
  const fetch = t.mock.method(globalThis, "fetch", async (_url: string) => Response.json(payload));
  for (const policyReport of comparisons) {
    payload = comparisonPage(policyReport);
    const query = clientQuery({ ...filters, policyReport }, null, 25);
    assert.deepEqual(await inventory.listClients(query, request), { ok: true, data: payload }, policyReport);
    const url = requestUrl(fetch.mock.calls.at(-1)!.arguments[0]);
    assert.equal(url.pathname, "/api/management/clients");
    assert.deepEqual(Object.fromEntries(url.searchParams), {
      q: "PC", site: "east", group: "lab", os: "macos", sort: "name", direction: "asc", limit: "25", policyReport,
    });
  }
});

test("adapter rejects mixed comparison rows and malformed selection snapshots", async t => {
  const policyReport = "terminal:unverified";
  const valid = comparisonPage(policyReport);
  let payload: unknown;
  t.mock.method(globalThis, "fetch", async () => Response.json(payload));
  const query = clientQuery({ ...filters, policyReport }, null, 25);
  for (const [label, forged] of [
    ["missing echo", { policyReport: undefined }],
    ["legacy echo", { policyReport: "terminal:unknown" }],
    ["legacy row after valid row", { total: 2, items: [...valid.items, { ...row, id: "pc2", policyReport: "terminal:unknown" }] }],
    ["wrong module", { items: [{ ...row, policyReport: "clipboard.text-image:unverified" }] }],
    ["missing row report", { items: [row] }],
    ["planned installs", { planned: 1 }],
    ["missing cursor", { selectionCursor: undefined }],
    ["blank cursor", { selectionCursor: " " }],
    ["nonstring cursor", { selectionCursor: 1 }],
  ] as const) {
    payload = { ...valid, ...forged };
    assert.deepEqual(await inventory.listClients(query, request), POLICY_UNAVAILABLE, label);
  }
  payload = valid;
  assert.equal((await inventory.listClients(clientQuery(filters, null, 25), request)).ok, false);
});

test("legacy policy filters still work without a selection cursor and reject comparison rows", async t => {
  let payload: ClientPage;
  t.mock.method(globalThis, "fetch", async () => Response.json(payload));
  for (const policyReport of ["terminal:unknown", "clipboard.text-image:changed", "terminal:allow"] as const) {
    const { selectionCursor: _cursor, ...legacy } = comparisonPage(policyReport);
    payload = legacy;
    const query = clientQuery({ ...filters, policyReport }, null, 25);
    assert.deepEqual(await inventory.listClients(query, request), { ok: true, data: legacy });
    payload = { ...legacy, items: [{ ...row, policyReport: "terminal:unverified" }] };
    assert.deepEqual(await inventory.listClients(query, request), POLICY_UNAVAILABLE);
  }
});

test("adapter requires both unassigned group and comparison conditions", async t => {
  const policyReport = "clipboard.text-image:different";
  const assignmentGap = "group";
  const matchingRow = { ...row, group: null, policyReport } satisfies ClientPage["items"][number];
  const valid = { ...comparisonPage(policyReport), assignmentGap, items: [matchingRow] } satisfies ClientPage;
  let payload: ClientPage = valid;
  const fetch = t.mock.method(globalThis, "fetch", async (_url: string) => Response.json(payload));
  const query = clientQuery({ ...filters, group: null, assignmentGap, policyReport }, "snapshot+/=", 25);
  assert.deepEqual(await inventory.listClients(query, request), { ok: true, data: valid });
  const params = requestUrl(fetch.mock.calls[0].arguments[0]).searchParams;
  assert.deepEqual(Object.fromEntries(params), {
    q: "PC", site: "east", os: "macos", sort: "name", direction: "asc", limit: "25",
    cursor: "snapshot+/=", assignmentGap, policyReport,
  });
  payload = { ...valid, items: [{ ...matchingRow, group: row.group }] };
  assert.deepEqual(await inventory.listClients(query, request),
    { ok: false, error: { status: 503, code: "unavailable", assignmentMismatch: true } });
  payload = { ...valid, items: [{ ...matchingRow, policyReport: "clipboard.text-image:same" }] };
  assert.deepEqual(await inventory.listClients(query, request), POLICY_UNAVAILABLE);
});
