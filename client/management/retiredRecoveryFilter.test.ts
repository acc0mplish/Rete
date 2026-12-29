import assert from "node:assert/strict";
import { test } from "node:test";
import type { RetiredPage, RetiredQuery } from "../src/components/management/contracts.ts";
import { inventory } from "./inventory.ts";

const request = { scopeRevision: "rev-1", signal: new AbortController().signal };
const query = {
  q: "PC", site: "site + 1", cursor: "opaque+/=?", generation: 2,
  retiredFrom: "2024-02-29", retiredTo: "2024-02-29",
} satisfies RetiredQuery;
const retiredAt = "2024-02-28T15:00:00.000Z";
const row = {
  id: "pc_1", generation: query.generation, siteId: query.site, retiredAt,
  events: [{ kind: "retired", generation: query.generation, siteId: query.site, recordedAt: retiredAt }],
} as const;
const page = {
  scopeRevision: request.scopeRevision, generation: query.generation,
  total: 21, nextCursor: null, items: [row],
} satisfies RetiredPage;
const recoveryQuery = { ...query, recovery: true } as const;
const states = ["pending", "confirmed", "unknown"] as const;
const pendingRow = { ...row, recoveryAtRetirement: "pending" } as const;
const recoveryPage = { ...page, recovery: true, items: [pendingRow] } as const;
const filteredQuery = { ...recoveryQuery, recoveryState: "pending" } as const;
const filteredPage = { ...recoveryPage, recoveryState: "pending" } as const;
const unavailable = { ok: false, error: { status: 503, code: "unavailable" } };

test("listRetired sends each recovery state with existing filters and the cursor", async t => {
  let body: RetiredPage = page;
  const fetch = t.mock.method(globalThis, "fetch", async (_url: string, _init: RequestInit) =>
    Response.json(body));

  for (const recoveryState of states) {
    body = { ...recoveryPage, recoveryState, items: [{ ...row, recoveryAtRetirement: recoveryState }] };
    assert.deepEqual(await inventory.listRetired!({ ...recoveryQuery, recoveryState }, request),
      { ok: true, data: body });
    const [input, init] = fetch.mock.calls.at(-1)!.arguments;
    const url = new URL(input, "https://rete.invalid");
    assert.equal(url.pathname, "/api/management/retired");
    const expected = { ...query, generation: "2", recovery: "1", recoveryState };
    assert.equal(url.searchParams.size, Object.keys(expected).length);
    assert.deepEqual(Object.fromEntries(url.searchParams), expected);
    assert.equal(new Headers(init.headers).get("X-Rete-Scope-Revision"), request.scopeRevision);
    assert.equal(init.signal, request.signal);
  }
});

test("listRetired omits an unset recovery state and accepts mixed states with recovery enabled", async t => {
  const firstQuery = { ...query, cursor: null };
  const firstPage = { ...page, total: 1 };
  let body: RetiredPage = firstPage;
  const fetch = t.mock.method(globalThis, "fetch", async (_url: string) => Response.json(body));

  assert.deepEqual(await inventory.listRetired!(firstQuery, request), { ok: true, data: body });
  body = {
    ...recoveryPage, total: states.length,
    items: states.map(recoveryAtRetirement => ({ ...row, id: `pc_${recoveryAtRetirement}`, recoveryAtRetirement })),
  };
  assert.deepEqual(await inventory.listRetired!({ ...firstQuery, recovery: true }, request),
    { ok: true, data: body });

  const params = fetch.mock.calls.map(({ arguments: [input] }) =>
    new URL(input, "https://rete.invalid").searchParams);
  assert.deepEqual(params.map(value => value.getAll("recovery")), [[], ["1"]]);
  assert.deepEqual(params.map(value => value.getAll("recoveryState")), [[], []]);
});

test("listRetired rejects invalid recovery queries before fetching", async t => {
  const fetch = t.mock.method(globalThis, "fetch", async () => Response.json(filteredPage));
  const invalidPatches = [
    ...states.map(recoveryState => ({ recoveryState })),
    ...[false, null, "1", 1].map(recovery => ({ recovery, recoveryState: "pending" })),
    ...["", " pending", "Pending", "all", null, 1, true, ["pending"]].map(recoveryState =>
      ({ recovery: true, recoveryState })),
  ];
  for (const patch of invalidPatches) {
    const invalid = { ...query, ...patch } as RetiredQuery;
    assert.deepEqual(await inventory.listRetired!(invalid, request),
      { ok: false, error: { status: 400, code: "invalid-query" } }, JSON.stringify(patch));
  }
  assert.equal(fetch.mock.callCount(), 0);
});

test("listRetired requires an exact recovery state echo even on an empty page", async t => {
  const firstQuery = { ...filteredQuery, cursor: null };
  const emptyPage = { ...filteredPage, total: 0, items: [] };
  let body: unknown = emptyPage;
  t.mock.method(globalThis, "fetch", async () => Response.json(body));

  assert.deepEqual(await inventory.listRetired!(firstQuery, request), { ok: true, data: emptyPage });
  for (const [label, patch] of [
    ["missing state echo", { recoveryState: undefined }],
    ["different valid state echo", { recoveryState: "confirmed" }],
    ["invalid state echo", { recoveryState: "Pending" }],
    ["null state echo", { recoveryState: null }],
    ["missing recovery echo", { recovery: undefined }],
    ["incorrect recovery echo", { recovery: 1 }],
    ["extra response key", { extra: true }],
    ["replacement key with missing state echo", { recoveryState: undefined, extra: true }],
  ] as const) {
    body = { ...emptyPage, ...patch };
    assert.deepEqual(await inventory.listRetired!(firstQuery, request), unavailable, label);
  }
});

test("listRetired rejects a missing, invalid, or mismatched state on any filtered row", async t => {
  let body: unknown;
  t.mock.method(globalThis, "fetch", async () => Response.json(body));
  for (const recoveryAtRetirement of [undefined, null, 1, "Pending", "confirmed", "unknown"]) {
    body = {
      ...filteredPage, total: 22,
      items: [pendingRow, { ...row, id: "pc_2", recoveryAtRetirement }],
    };
    assert.deepEqual(await inventory.listRetired!(filteredQuery, request), unavailable,
      String(recoveryAtRetirement));
  }
});

test("listRetired rejects unsolicited recovery fields and invalid unfiltered recovery rows", async t => {
  let body: unknown;
  t.mock.method(globalThis, "fetch", async () => Response.json(body));
  for (const [label, filters, payload] of [
    ["unsolicited echo with recovery enabled", recoveryQuery, filteredPage],
    ["null unsolicited echo with recovery enabled", recoveryQuery, { ...recoveryPage, recoveryState: null }],
    ["unsolicited echo with recovery disabled", query, { ...page, recoveryState: "pending" }],
    ["unsolicited recovery mode", query, { ...page, recovery: true }],
    ["unsolicited row state", query, { ...page, items: [pendingRow] }],
    ["missing row state", recoveryQuery, { ...recoveryPage, items: [row] }],
    ["invalid row state", recoveryQuery, {
      ...recoveryPage, items: [{ ...row, recoveryAtRetirement: "all" }],
    }],
  ] as const) {
    body = payload;
    assert.deepEqual(await inventory.listRetired!(filters, request), unavailable, label);
  }
});
