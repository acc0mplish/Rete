import assert from "node:assert/strict";
import { test } from "node:test";
import { CERTIFICATE_STATES, clientQuery, MAX_PAGE_SIZE } from "../src/components/management/contracts.ts";
import type { ClientFilters, ClientPage, DeviceRow } from "../src/components/management/contracts.ts";
import { collectSelection, policyFilterBlocked, shouldClearPolicySelection } from "../src/components/management/querySelection.ts";
import { inventory } from "./inventory.ts";

const filters: ClientFilters = {
  q: "Workstation", site: "east", group: "lab", os: "macos", status: null,
  sort: { by: "name", direction: "asc" },
};
const active = { ...filters, certificateState: "soon" } as const;
const request = { scopeRevision: "rev-1", signal: new AbortController().signal };
const row: DeviceRow = {
  id: "pc1", name: "Workstation A", editVersion: "v1", alias: null,
  site: { id: "east", label: "East" }, group: { id: "lab", label: "Lab", siteId: "east" }, owner: null,
  os: "macos", version: "1.0.0", lastReportAt: "2026-12-27T00:00:00.000Z", reportState: "normal",
};
const page: ClientPage = {
  asOf: "2026-12-28T00:00:00.000Z", scopeRevision: request.scopeRevision, collection: [],
  counts: { normal: 1, delayed: 0, "long-unreported": 0, "never-reported": 0, pending: 0 },
  planned: 2, items: [row], total: 1, nextCursor: null,
};
const matchingRow = { ...row, certificateState: active.certificateState };
const filteredPage = {
  ...page, planned: 0, certificateState: active.certificateState,
  selectionCursor: "selection+/=", items: [matchingRow],
} satisfies ClientPage;
const rows = Array.from({ length: MAX_PAGE_SIZE + 1 }, (_, index) => ({
  ...matchingRow, id: `pc-${index}`,
}));
const displayPage = {
  ...filteredPage, total: rows.length, items: rows.slice(0, 50), nextCursor: "display-next",
};
const firstPage = { ...displayPage, items: rows.slice(0, MAX_PAGE_SIZE), nextCursor: "collect-next+/=" };
const secondPage = { ...firstPage, items: rows.slice(MAX_PAGE_SIZE), nextCursor: null };
const forbidden = { ok: false, error: { status: 403, code: "forbidden" } } as const;

type FetchInput = Parameters<typeof globalThis.fetch>[0];

function clientsUrl(input: FetchInput) {
  const url = new URL(input instanceof Request ? input.url : input, "https://rete.invalid");
  assert.equal(url.pathname, "/api/management/clients");
  return Object.fromEntries(url.searchParams);
}

test("listClients sends every certificate state alongside existing filters and omits unset states", async t => {
  let payload = page;
  const fetch = t.mock.method(globalThis, "fetch", async (_input: FetchInput) => Response.json(payload));
  const baseParams = {
    q: "Workstation", site: "east", group: "lab", os: "macos",
    sort: "name", direction: "asc", limit: "50",
  };
  for (const certificateState of [undefined, null] as const) {
    const query = clientQuery({ ...filters, certificateState }, null, 50);
    assert.equal(Object.hasOwn(query, "certificateState"), false);
    assert.deepEqual(await inventory.listClients({ ...query, certificateState }, request), { ok: true, data: page });
    assert.deepEqual(clientsUrl(fetch.mock.calls.at(-1)!.arguments[0]), baseParams);
  }

  assert.deepEqual(CERTIFICATE_STATES, ["expired", "soon", "later", "unknown", "missing"]);
  for (const certificateState of CERTIFICATE_STATES) {
    payload = { ...filteredPage, certificateState, items: [{ ...row, certificateState }] };
    const query = clientQuery({ ...filters, certificateState }, "opaque+/=", 50);
    assert.deepEqual(await inventory.listClients(query, request), { ok: true, data: payload });
    assert.deepEqual(clientsUrl(fetch.mock.calls.at(-1)!.arguments[0]), {
      ...baseParams, certificateState, cursor: "opaque+/=",
    });
  }
});

test("listClients rejects forged and unsolicited certificate metadata", async t => {
  let payload: unknown;
  t.mock.method(globalThis, "fetch", async () => Response.json(payload));
  for (const [label, forged] of [
    ["ignored filter", page],
    ["missing page state", { ...filteredPage, certificateState: undefined }],
    ["wrong page state", { ...filteredPage, certificateState: "later" }],
    ["planned installs", { ...filteredPage, planned: 1 }],
    ["missing row state", { ...filteredPage, items: [row] }],
    ["wrong row state after valid row", {
      ...filteredPage, total: 2, items: [matchingRow, { ...row, id: "pc2", certificateState: "later" }],
    }],
    ["missing selection cursor", { ...filteredPage, selectionCursor: undefined }],
    ["blank selection cursor", { ...filteredPage, selectionCursor: "" }],
    ["non-string selection cursor", { ...filteredPage, selectionCursor: 1 }],
  ] as const) {
    payload = forged;
    const result = await inventory.listClients(clientQuery(active, null, 50), request);
    assert.equal(result.ok, false, label);
    assert.equal(result.error.status, 503, label);
  }

  for (payload of [
    { ...page, certificateState: "soon" },
    { ...page, certificateState: null },
    { ...page, items: [matchingRow] },
    { ...page, items: [{ ...row, certificateState: null }] },
    { ...page, selectionCursor: "unexpected" },
  ]) {
    const result = await inventory.listClients(clientQuery(filters, null, 50), request);
    assert.equal(result.ok, false);
    assert.equal(result.error.status, 503);
  }
});

test("collectSelection uses the displayed snapshot cursor and keeps the filter intersection across pages", async t => {
  const fetch = t.mock.method(globalThis, "fetch", async (input: FetchInput) => {
    const { cursor } = clientsUrl(input);
    return Response.json(cursor === filteredPage.selectionCursor ? firstPage : secondPage);
  });
  assert.deepEqual(await collectSelection(inventory, active, request, displayPage), { ok: true, data: rows });
  const params = fetch.mock.calls.map(call => clientsUrl(call.arguments[0]));
  assert.deepEqual(params, [displayPage.selectionCursor, firstPage.nextCursor].map(cursor => ({
    q: "Workstation", site: "east", group: "lab", os: "macos", sort: "name", direction: "asc",
    limit: "100", certificateState: "soon", cursor,
  })));
});

test("collectSelection aborts on snapshot drift from the first or any later response", async t => {
  let payloads: ClientPage[];
  const fetch = t.mock.method(globalThis, "fetch", async () => {
    const next = payloads.shift();
    assert.ok(next, "unexpected additional request");
    return Response.json(next);
  });
  for (const patch of [
    { asOf: "2026-12-28T00:00:00.001Z" },
    { total: rows.length + 1 },
    { selectionCursor: "changed" },
    { selectionCursor: undefined },
  ]) {
    for (const forged of [[{ ...firstPage, ...patch }], [firstPage, { ...secondPage, ...patch }]]) {
      payloads = forged.slice();
      fetch.mock.resetCalls();
      const result = await collectSelection(inventory, active, request, displayPage);
      assert.equal(result.ok, false, JSON.stringify(patch));
      assert.equal(fetch.mock.callCount(), forged.length);
    }
  }

  const total = rows.length + 1;
  for (const forged of [
    [{ ...firstPage, total, nextCursor: displayPage.selectionCursor }],
    [{ ...firstPage, total }, { ...secondPage, total, nextCursor: firstPage.nextCursor }],
  ]) {
    payloads = forged.slice();
    fetch.mock.resetCalls();
    const result = await collectSelection(inventory, active, request, { ...displayPage, total });
    assert.equal(result.ok, false);
    assert.equal(fetch.mock.callCount(), forged.length);
  }
});

test("collectSelection requires a valid displayed page for certificate filtering", async t => {
  const fetch = t.mock.method(globalThis, "fetch", async () => Response.json(firstPage));
  for (const original of [undefined, page, { ...displayPage, selectionCursor: undefined }]) {
    assert.equal((await collectSelection(inventory, active, request, original)).ok, false);
  }
  assert.equal(fetch.mock.callCount(), 0);
});

test("listClients and collectSelection preserve query, cursor, and authorization errors", async t => {
  let response: () => Response;
  const fetch = t.mock.method(globalThis, "fetch", async () => response());
  for (const [status, code] of [[400, "invalid-query"], [400, "cursor-expired"], [403, "forbidden"], [503, "unavailable"]] as const) {
    response = () => Response.json({ code }, { status });
    const expected = { ok: false, error: { status, code } };
    assert.deepEqual(await inventory.listClients(clientQuery(active, null, 50), request), expected);
    let first = true;
    response = () => {
      if (!first) return Response.json({ code }, { status });
      first = false;
      return Response.json(firstPage);
    };
    assert.deepEqual(await collectSelection(inventory, active, request, displayPage), expected);
  }

  response = () => Response.json({ ...firstPage, scopeRevision: "rev-2" });
  fetch.mock.resetCalls();
  assert.deepEqual(await collectSelection(inventory, active, request, displayPage), forbidden);
  assert.equal(fetch.mock.callCount(), 1);
});

test("unfiltered selection still starts without a cursor and certificate access loss clears selection", async t => {
  const fetch = t.mock.method(globalThis, "fetch", async (_input: FetchInput) => Response.json(page));
  assert.deepEqual(await collectSelection(inventory, filters, request), { ok: true, data: [row] });
  const params = clientsUrl(fetch.mock.calls[0].arguments[0]);
  assert.equal(params.cursor, undefined);
  assert.equal(params.certificateState, undefined);

  assert.equal(policyFilterBlocked(active, true), false);
  assert.equal(policyFilterBlocked(active, false), true);
  const reset = { ...active, certificateState: null };
  assert.equal(policyFilterBlocked(reset, false), false);
  assert.equal(shouldClearPolicySelection(active, forbidden.error), true);
  assert.equal(shouldClearPolicySelection(reset, forbidden.error), false);
});
