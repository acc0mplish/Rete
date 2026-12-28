import assert from "node:assert/strict";
import { test } from "node:test";
import type { RetiredQuery } from "../src/components/management/contracts.ts";
import { inventory } from "./inventory.ts";

const request = { scopeRevision: "rev-1", signal: new AbortController().signal };
const query = { q: "PC", site: "site + 1", cursor: "opaque+/=?", retiredFrom: "2024-02-29" };
const retiredAt = "2024-02-28T15:00:00.000Z";
const row = {
  id: "pc_1", generation: 2, siteId: query.site, retiredAt,
  events: [
    { kind: "retired", generation: 2, siteId: query.site, recordedAt: retiredAt },
    { kind: "registered", generation: 1, siteId: "prior", recordedAt: "2023-01-01T00:00:00Z" },
  ],
};
const legacyPage = { scopeRevision: request.scopeRevision, total: 21, nextCursor: null, items: [row] };
const filteredPage = { ...legacyPage, generation: 2 };
const unavailable = { ok: false, error: { status: 503, code: "unavailable" } };
const invalidQuery = { ok: false, error: { status: 400, code: "invalid-query" } };

test("retired generation travels with existing filters and retains earlier history", async t => {
  const fetch = t.mock.method(globalThis, "fetch", async (_url: string, _init: RequestInit) =>
    Response.json(filteredPage));
  assert.deepEqual(await inventory.listRetired!({ ...query, generation: 2 }, request),
    { ok: true, data: filteredPage });
  const [input, init] = fetch.mock.calls[0].arguments;
  const url = new URL(input, "https://example.test");
  assert.equal(url.pathname, "/api/management/retired");
  assert.equal(url.searchParams.size, 5);
  assert.deepEqual(Object.fromEntries(url.searchParams), { ...query, generation: "2" });
  assert.equal(new Headers(init.headers).get("X-Rete-Scope-Revision"), request.scopeRevision);
  assert.equal(init.signal, request.signal);
});

test("retired generation serializes both safe integer limits on empty pages", async t => {
  const query = { q: "", site: null, cursor: null };
  for (const generation of [1, Number.MAX_SAFE_INTEGER]) {
    const body = { ...legacyPage, generation, total: 0, items: [] };
    const fetch = t.mock.method(globalThis, "fetch", async (_url: string) => Response.json(body));
    assert.deepEqual(await inventory.listRetired!({ ...query, generation }, request), { ok: true, data: body });
    assert.equal(fetch.mock.calls[0].arguments[0], `/api/management/retired?generation=${generation}`);
    fetch.mock.restore();
  }
});

test("invalid retired generations fail before fetch", async t => {
  const fetch = t.mock.method(globalThis, "fetch", async () => Response.json(filteredPage));
  for (const generation of [0, -1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1, "2", null, true]) {
    const invalid = { ...query, generation } as RetiredQuery;
    assert.deepEqual(await inventory.listRetired!(invalid, request), invalidQuery, String(generation));
  }
  assert.equal(fetch.mock.callCount(), 0);
});

test("retired generation rejects missing or forged response conditions and rows", async t => {
  let body: unknown;
  t.mock.method(globalThis, "fetch", async () => Response.json(body));
  for (const forged of [
    legacyPage,
    { ...filteredPage, generation: 3 },
    { ...filteredPage, generation: "2" },
    { ...filteredPage, extra: true },
    { ...filteredPage, items: [{ ...row, generation: 3, events: [{ ...row.events[0], generation: 3 }, row.events[1]] }] },
  ]) {
    body = forged;
    assert.deepEqual(await inventory.listRetired!({ ...query, generation: 2 }, request), unavailable);
  }
});

test("retired requests without generation accept the four-field legacy page only", async t => {
  let body = legacyPage;
  const fetch = t.mock.method(globalThis, "fetch", async (_url: string) => Response.json(body));
  assert.deepEqual(await inventory.listRetired!(query, request), { ok: true, data: legacyPage });
  const [input] = fetch.mock.calls[0].arguments;
  assert.equal(new URL(input, "https://example.test").searchParams.has("generation"), false);
  body = filteredPage;
  assert.deepEqual(await inventory.listRetired!(query, request), unavailable);
});

test("retired generation preserves HTTP errors", async t => {
  let status = 400;
  t.mock.method(globalThis, "fetch", async () => Response.json({ code: "cursor-expired" }, { status }));
  assert.deepEqual(await inventory.listRetired!({ ...query, generation: 2 }, request),
    { ok: false, error: { status, code: "cursor-expired" } });
  status = 403;
  assert.deepEqual(await inventory.listRetired!({ ...query, generation: 2 }, request),
    { ok: false, error: { status, code: "forbidden" } });
});

test("retired generation validates against the request snapshot after fetch starts", async t => {
  const mutableQuery = { ...query, generation: 2 };
  const fetch = t.mock.method(globalThis, "fetch", async (_url: string) => {
    await Promise.resolve();
    mutableQuery.generation = 3;
    return Response.json(filteredPage);
  });
  assert.deepEqual(await inventory.listRetired!(mutableQuery, request), { ok: true, data: filteredPage });
  const [input] = fetch.mock.calls[0].arguments;
  assert.equal(new URL(input, "https://example.test").searchParams.get("generation"), "2");
});
