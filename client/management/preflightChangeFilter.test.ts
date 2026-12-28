import assert from "node:assert/strict";
import { test } from "node:test";
import { PREFLIGHT_CHANGES, clientQuery, MAX_PAGE_SIZE } from "../src/components/management/contracts.ts";
import type { ClientFilters, ClientPage, DeviceRow } from "../src/components/management/contracts.ts";
import { collectSelection, policyFilterBlocked, shouldClearPolicySelection } from "../src/components/management/querySelection.ts";
import { inventory } from "./inventory.ts";

const filters: ClientFilters = {
  q: "Workstation", site: "east", group: "lab", os: "macos", status: null,
  sort: { by: "name", direction: "asc" },
};
const active = { ...filters, preflightChange: "restart" } as const;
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
const matchingRow = { ...row, preflightChange: active.preflightChange };
const filteredPage = {
  ...page, planned: 0, preflightChange: active.preflightChange,
  selectionCursor: "selection+/=", items: [matchingRow],
} satisfies ClientPage;
const rows = Array.from({ length: MAX_PAGE_SIZE + 1 }, (_, index) => ({
  ...matchingRow, id: `pc-${index}`,
}));
const displayPage = {
  ...filteredPage, total: rows.length, counts: { ...page.counts, normal: rows.length }, items: rows.slice(0, 50), nextCursor: "display-next",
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

test("listClients sends every preflight change alongside existing filters and omits unset values", async t => {
  let payload = page;
  const fetch = t.mock.method(globalThis, "fetch", async (_input: FetchInput) => Response.json(payload));
  const baseParams = {
    q: "Workstation", site: "east", group: "lab", os: "macos",
    sort: "name", direction: "asc", limit: "50",
  };
  for (const preflightChange of [undefined, null] as const) {
    const query = clientQuery({ ...filters, preflightChange }, null, 50);
    assert.equal(Object.hasOwn(query, "preflightChange"), false);
    assert.deepEqual(await inventory.listClients({ ...query, preflightChange }, request), { ok: true, data: page });
    assert.deepEqual(clientsUrl(fetch.mock.calls.at(-1)!.arguments[0]), baseParams);
  }

  assert.deepEqual(PREFLIGHT_CHANGES, ["space", "windows", "macos", "linux", "restart", "incomparable"]);
  for (const preflightChange of PREFLIGHT_CHANGES) {
    payload = { ...filteredPage, preflightChange, items: [{ ...row, preflightChange }] };
    const query = clientQuery({ ...filters, preflightChange }, "opaque+/=", 50);
    assert.deepEqual(await inventory.listClients(query, request), { ok: true, data: payload });
    assert.deepEqual(clientsUrl(fetch.mock.calls.at(-1)!.arguments[0]), {
      ...baseParams, preflightChange, cursor: "opaque+/=",
    });
  }
});

test("listClients rejects forged and unsolicited preflight metadata", async t => {
  let payload: unknown;
  t.mock.method(globalThis, "fetch", async () => Response.json(payload));
  for (const [label, forged] of [
    ["ignored filter", page],
    ["missing page state", { ...filteredPage, preflightChange: undefined }],
    ["wrong page state", { ...filteredPage, preflightChange: "space" }],
    ["planned installs", { ...filteredPage, planned: 1 }],
    ["missing row state", { ...filteredPage, items: [row] }],
    ["wrong row state after valid row", {
      ...filteredPage, total: 2, items: [matchingRow, { ...row, id: "pc2", preflightChange: "space" }],
    }],
    ["missing selection cursor", { ...filteredPage, selectionCursor: undefined }],
    ["whitespace selection cursor", { ...filteredPage, selectionCursor: " " }],
    ["blank selection cursor", { ...filteredPage, selectionCursor: "" }],
    ["non-string selection cursor", { ...filteredPage, selectionCursor: 1 }],
  ] as const) {
    payload = forged;
    const result = await inventory.listClients(clientQuery(active, null, 50), request);
    assert.equal(result.ok, false, label);
    assert.equal(result.error.status, 503, label);
  }

  for (payload of [
    { ...page, preflightChange: "restart" },
    { ...page, preflightChange: null },
    { ...page, items: [matchingRow] },
    { ...page, items: [{ ...row, preflightChange: null }] },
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
    limit: "100", preflightChange: "restart", cursor,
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
    { preflightChange: "space" },
    { planned: 1 },
  ] satisfies Partial<ClientPage>[]) {
    for (const forged of [[{ ...firstPage, ...patch }], [firstPage, { ...secondPage, ...patch }]]) {
      payloads = forged.slice();
      fetch.mock.resetCalls();
      const result = await collectSelection(inventory, active, request, displayPage);
      assert.equal(result.ok, false, JSON.stringify(patch));
      assert.equal(shouldClearPolicySelection(active, result.error), true);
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

test("collectSelection requires a valid displayed page for preflight filtering", async t => {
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

  const revisedPage = { ...secondPage, scopeRevision: "rev-2" };
  for (const pages of [[revisedPage], [firstPage, revisedPage]]) {
    const remaining = pages.slice();
    response = () => Response.json(remaining.shift());
    fetch.mock.resetCalls();
    assert.deepEqual(await collectSelection(inventory, active, request, displayPage), forbidden);
    assert.equal(fetch.mock.callCount(), pages.length);
  }
});

test("unfiltered selection still starts without a cursor and preflight access loss clears selection", async t => {
  const fetch = t.mock.method(globalThis, "fetch", async (_input: FetchInput) => Response.json(page));
  assert.deepEqual(await collectSelection(inventory, filters, request), { ok: true, data: [row] });
  const params = clientsUrl(fetch.mock.calls[0].arguments[0]);
  assert.equal(params.cursor, undefined);
  assert.equal(params.preflightChange, undefined);

  assert.equal(policyFilterBlocked(active, true), false);
  assert.equal(policyFilterBlocked(active, false), true);
  const reset = { ...active, preflightChange: null };
  assert.equal(policyFilterBlocked(reset, false), false);
  assert.equal(shouldClearPolicySelection(active, forbidden.error), true);
  assert.equal(shouldClearPolicySelection(reset, forbidden.error), false);
});

test("certificate-only selection accepts a shared cursor with preflight unset", async t => {
  const certificateOnly = { ...filters, certificateState: "soon", preflightChange: null } as const;
  const certificatePage = {
    ...page, planned: 0, certificateState: certificateOnly.certificateState,
    selectionCursor: "certificate+/=",
    items: [{ ...row, certificateState: certificateOnly.certificateState }],
  };
  const fetch = t.mock.method(globalThis, "fetch", async (_input: FetchInput) => Response.json(certificatePage));
  const listed = await inventory.listClients(clientQuery(certificateOnly, null, 50), request);
  assert.deepEqual(listed, { ok: true, data: certificatePage });
  assert.ok(listed.ok);
  assert.deepEqual(await collectSelection(inventory, certificateOnly, request, listed.data), {
    ok: true, data: certificatePage.items,
  });
  const params = fetch.mock.calls.map(call => clientsUrl(call.arguments[0]));
  assert.deepEqual(params.map(({ cursor, preflightChange, certificateState }) =>
    [cursor, preflightChange, certificateState]), [
    [undefined, undefined, "soon"],
    [certificatePage.selectionCursor, undefined, "soon"],
  ]);
});

test("preflight and certificate filters share one snapshot cursor across listing and selection", async t => {
  const combined = { ...active, certificateState: "soon" } as const;
  const combine = (source: ClientPage): ClientPage => ({
    ...source, certificateState: combined.certificateState,
    items: source.items.map(item => ({ ...item, certificateState: combined.certificateState })),
  });
  const displayed = combine(displayPage);
  const first = combine(firstPage);
  const second = combine(secondPage);
  let lastPage = second;
  const fetch = t.mock.method(globalThis, "fetch", async (input: FetchInput) => {
    const { cursor } = clientsUrl(input);
    if (cursor === undefined) return Response.json(displayed);
    if (cursor === displayed.selectionCursor) return Response.json(first);
    assert.equal(cursor, first.nextCursor);
    return Response.json(lastPage);
  });

  const listed = await inventory.listClients(clientQuery(combined, null, 50), request);
  assert.deepEqual(listed, { ok: true, data: displayed });
  assert.ok(listed.ok);
  assert.deepEqual(await collectSelection(inventory, combined, request, listed.data), {
    ok: true, data: [...first.items, ...second.items],
  });
  const params = fetch.mock.calls.map(call => clientsUrl(call.arguments[0]));
  assert.deepEqual(params.map(({ cursor, preflightChange, certificateState, limit }) =>
    [cursor, preflightChange, certificateState, limit]), [
    [undefined, "restart", "soon", "50"],
    [displayed.selectionCursor, "restart", "soon", "100"],
    [first.nextCursor, "restart", "soon", "100"],
  ]);

  for (const forged of [
    { ...second, selectionCursor: "changed" },
    { ...second, items: second.items.map(item => ({ ...item, preflightChange: "space" as const })) },
    { ...second, items: second.items.map(item => ({ ...item, certificateState: "later" as const })) },
  ]) {
    lastPage = forged;
    fetch.mock.resetCalls();
    const result = await collectSelection(inventory, combined, request, listed.data);
    assert.equal(result.ok, false);
    assert.equal(fetch.mock.callCount(), 2);
  }
});
