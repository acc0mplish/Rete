import assert from "node:assert/strict";
import { test } from "node:test";
import type { RetiredInstallation, RetiredPage, RetiredQuery } from "../src/components/management/contracts.ts";
import { inventory } from "./inventory.ts";

const request = { scopeRevision: "rev-1", signal: new AbortController().signal };
const query = {
  q: "PC",
  site: "site + 1",
  cursor: "opaque+/=?",
  retiredFrom: "2024-02-29",
  retiredTo: "2024-02-29",
  generation: 2,
} satisfies RetiredQuery;
const retiredAt = "2024-02-28T15:00:00Z";
const row: RetiredInstallation = {
  id: "pc_1",
  generation: 2,
  siteId: query.site,
  retiredAt,
  events: [{ kind: "retired", generation: 2, siteId: query.site, recordedAt: retiredAt }],
};
const page: RetiredPage = {
  scopeRevision: request.scopeRevision,
  generation: query.generation,
  total: 21,
  nextCursor: null,
  items: [row],
};
const recoveryQuery = { ...query, recovery: true } satisfies RetiredQuery;
const recoveryRow = { ...row, recoveryAtRetirement: "pending" } satisfies RetiredInstallation;
const recoveryPage = { ...page, recovery: true, items: [recoveryRow] } satisfies RetiredPage;
const unavailable = { ok: false, error: { status: 503, code: "unavailable" } };

test("retired recovery serializes with existing filters and accepts each recorded state", async t => {
  let body: RetiredPage = recoveryPage;
  const fetch = t.mock.method(globalThis, "fetch", async (_url: string, _init: RequestInit) =>
    Response.json(body));
  for (const state of ["pending", "confirmed", "unknown"] as const) {
    body = { ...recoveryPage, items: [{ ...row, recoveryAtRetirement: state }] };
    assert.deepEqual(await inventory.listRetired!(recoveryQuery, request), { ok: true, data: body });
  }
  assert.equal(fetch.mock.callCount(), 3);
  for (const { arguments: [input, init] } of fetch.mock.calls) {
    const url = new URL(input, "https://example.test");
    assert.equal(url.pathname, "/api/management/retired");
    assert.equal(url.searchParams.size, 7);
    assert.deepEqual(Object.fromEntries(url.searchParams), { ...query, generation: "2", recovery: "1" });
    assert.equal(new Headers(init.headers).get("X-Rete-Scope-Revision"), request.scopeRevision);
    assert.equal(init.signal, request.signal);
  }
});

test("retired recovery requires true or undefined before fetch", async t => {
  const fetch = t.mock.method(globalThis, "fetch", async () => Response.json(page));
  for (const recovery of [false, null, 1, "1", "true", {}]) {
    const invalid = { ...query, recovery } as unknown as RetiredQuery;
    assert.deepEqual(await inventory.listRetired!(invalid, request),
      { ok: false, error: { status: 400, code: "invalid-query" } });
  }
  assert.equal(fetch.mock.callCount(), 0);
});

test("retired recovery rejects missing, forged and extra response fields", async t => {
  let body: unknown;
  t.mock.method(globalThis, "fetch", async () => Response.json(body));
  for (const [label, forged] of Object.entries({
    "missing page marker": { ...page, items: [recoveryRow] },
    "false page marker": { ...recoveryPage, recovery: false },
    "numeric page marker": { ...recoveryPage, recovery: 1 },
    "missing row state": { ...recoveryPage, items: [row] },
    "forged row state": { ...recoveryPage, items: [{ ...recoveryRow, recoveryAtRetirement: "recovered" }] },
    "extra page field": { ...recoveryPage, extra: true },
    "extra row field": { ...recoveryPage, items: [{ ...recoveryRow, extra: true }] },
    "wrong generation": { ...recoveryPage, generation: 3 },
  })) {
    body = forged;
    assert.deepEqual(await inventory.listRetired!(recoveryQuery, request), unavailable, label);
  }
});

test("retired requests without recovery preserve existing response shape", async t => {
  let body: unknown = page;
  const fetch = t.mock.method(globalThis, "fetch", async (_url: string) => Response.json(body));
  for (const filters of [query, { ...query, recovery: undefined }]) {
    assert.deepEqual(await inventory.listRetired!(filters, request), { ok: true, data: page });
  }
  for (const { arguments: [input] } of fetch.mock.calls) {
    assert.equal(new URL(input, "https://example.test").searchParams.has("recovery"), false);
  }
  for (const unexpected of [{ ...page, recovery: true }, { ...page, items: [recoveryRow] }]) {
    body = unexpected;
    assert.deepEqual(await inventory.listRetired!(query, request), unavailable);
  }
});

test("empty retired recovery pages still require the recovery marker", async t => {
  const empty = { scopeRevision: request.scopeRevision, total: 0, nextCursor: null, items: [] };
  const filters = { q: "", site: null, cursor: null };
  let body: RetiredPage = { ...empty, recovery: true };
  t.mock.method(globalThis, "fetch", async () => Response.json(body));
  assert.deepEqual(await inventory.listRetired!({ ...filters, recovery: true }, request), { ok: true, data: body });
  body = empty;
  assert.deepEqual(await inventory.listRetired!({ ...filters, recovery: true }, request), unavailable);
  assert.deepEqual(await inventory.listRetired!(filters, request), { ok: true, data: empty });
});
