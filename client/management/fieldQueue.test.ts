import assert from "node:assert/strict";
import { test } from "node:test";
import type { FieldQueuePage, FieldQueueQuery } from "../src/components/management/contracts.ts";
import { inventory, readConsoleSession } from "./inventory.ts";

const scopeRevision = "synthetic-scope";
const site = "synthetic-site";
const changedAt = "2026-12-28T00:00:00.001Z";
const cursor = "c3ludGhldGlj." + "a".repeat(43);
const defaults: FieldQueueQuery = { q: "", site: null, state: "all", cursor: null };
const none = { id: "synthetic-01", name: "Synthetic 01", siteId: site, generation: 2, state: "none", changedAt: null } as const;
const pending = { ...none, id: "synthetic-02", state: "pending", changedAt } as const;
const confirmed = { ...none, id: "synthetic-03", state: "confirmed", changedAt } as const;
const page: FieldQueuePage = {
  scopeRevision, total: 3, counts: { none: 1, pending: 1, confirmed: 1 },
  items: [none, pending, confirmed], nextCursor: null,
};
const failure = (status: number, code: string) => ({ ok: false, error: { status, code } });
const unavailable = failure(503, "unavailable");

function list(query = defaults, signal = new AbortController().signal) {
  assert.ok(inventory.listFieldRecovery);
  return inventory.listFieldRecovery(query, { scopeRevision, signal });
}

test("field recovery queue issues a scoped GET, omits empty filters and accepts a missing site", async t => {
  let body = page;
  const fetch = t.mock.method(globalThis, "fetch", async (_url: string, _init: RequestInit) => Response.json(body));
  const signal = new AbortController().signal;
  assert.deepEqual(await list(defaults, signal), { ok: true, data: body });
  const [url, init] = fetch.mock.calls[0]!.arguments;
  assert.equal(typeof url, "string");
  const request = new URL(String(url), "https://synthetic.invalid");
  assert.equal(request.pathname, "/api/management/field-recovery-queue");
  assert.deepEqual([...request.searchParams], [["state", "all"]]);
  assert.ok(init);
  assert.equal(init.method ?? "GET", "GET");
  assert.equal(init.body, undefined);
  assert.equal(init.signal, signal);
  assert.equal(init.credentials, "same-origin");
  assert.equal(init.mode, "same-origin");
  assert.equal(init.redirect, "error");
  assert.equal(init.cache, "no-store");
  const headers = new Headers(init.headers);
  assert.equal(headers.get("Accept"), "application/json");
  assert.equal(headers.get("X-Rete-Scope-Revision"), scopeRevision);

  body = { ...page, total: 1, items: [confirmed] };
  assert.deepEqual(await list({ ...defaults, q: "SYNTHETIC", site, state: "confirmed" }), { ok: true, data: body });
  const filtered = new URL(String(fetch.mock.calls[1]!.arguments[0]), request);
  assert.deepEqual(Object.fromEntries(filtered.searchParams), { q: "SYNTHETIC", site, state: "confirmed" });

  body = { ...page, total: 0, counts: { none: 0, pending: 0, confirmed: 0 }, items: [] };
  assert.deepEqual(await list({ ...defaults, site: "synthetic-unregistered" }), { ok: true, data: body });
});

test("field recovery queue accepts a 20+1 result and forwards its cursor", async t => {
  const items = Array.from({ length: 21 }, (_, index) => ({
    ...pending, id: "synthetic-" + String(index).padStart(2, "0"),
  }));
  let body: FieldQueuePage = {
    ...page, total: 21, counts: { none: 0, pending: 21, confirmed: 0 },
    items: items.slice(0, 20), nextCursor: cursor,
  };
  const fetch = t.mock.method(globalThis, "fetch", async (_url: string) => Response.json(body));
  assert.deepEqual(await list(defaults), { ok: true, data: body });
  for (const badCursor of [null, "", "invalid cursor", "a".repeat(513)]) {
    body = { ...body, nextCursor: badCursor };
    assert.deepEqual(await list(defaults), unavailable);
  }
  body = { ...body, items: items.slice(20), nextCursor: null };
  assert.deepEqual(await list({ ...defaults, cursor }), { ok: true, data: body });
  const request = new URL(String(fetch.mock.calls.at(-1)!.arguments[0]), "https://synthetic.invalid");
  assert.equal(request.searchParams.get("cursor"), cursor);
});

test("field recovery queue rejects malformed and unbound responses", async t => {
  let body: unknown;
  t.mock.method(globalThis, "fetch", async () => Response.json(body));
  body = { ...page, scopeRevision: "synthetic-other-scope" };
  assert.deepEqual(await list(), failure(403, "forbidden"));
  for (const value of [
    null, [], { ...page, actorId: "synthetic-admin" }, { ...page, nextCursor: undefined },
    { ...page, total: 4 }, { ...page, counts: { ...page.counts, unknown: 0 } },
    { ...page, counts: { none: -1, pending: 2, confirmed: 2 } },
    { ...page, counts: { none: 0, pending: 1, confirmed: 2 } },
    { ...page, counts: { none: Number.MAX_SAFE_INTEGER, pending: 1, confirmed: 1 } },
    { ...page, items: [pending, none, confirmed] },
    { ...page, items: [none, none, confirmed] },
    { ...page, items: [none, pending] },
    { ...page, nextCursor: cursor },
    ...[
      { actorHash: "synthetic-owner" }, { state: "unknown" }, { generation: 0 },
      { generation: Number.MAX_SAFE_INTEGER + 1 }, { id: "bad/id" }, { siteId: "" },
      { changedAt: null }, { changedAt: "2026-02-30T00:00:00.001Z" },
      { changedAt: "2026-12-28T00:00:00Z" }, { changedAt: "2026-12-28T00:00:00.001+00:00" },
    ].map(patch => ({ ...page, items: [none, pending, { ...confirmed, ...patch }] })),
    { ...page, items: [{ ...none, changedAt }, pending, confirmed] },
  ]) {
    body = value;
    assert.deepEqual(await list(), unavailable, JSON.stringify(value));
  }
  body = page;
  for (const query of [{ ...defaults, q: "unmatched" }, { ...defaults, site: "other-site" }]) {
    assert.deepEqual(await list(query), unavailable);
  }
  body = { ...page, total: 1, items: [pending] };
  assert.deepEqual(await list({ ...defaults, state: "confirmed" }), unavailable);
});

test("field recovery queue surfaces authorization and cursor expiry", async t => {
  let response: Response;
  t.mock.method(globalThis, "fetch", async () => response);
  for (const [status, code] of [
    [400, "invalid-query"], [400, "cursor-expired"], [401, "unauthenticated"], [403, "forbidden"],
  ] as const) {
    response = Response.json({ code }, { status });
    assert.deepEqual(await list({ ...defaults, cursor }), failure(status, code));
  }
  response = new Response("{", { status: 200 });
  assert.deepEqual(await list(), unavailable);
});

test("field recovery queue cancels before dispatch and discards a response decoded after abort", async t => {
  const preAborted = new AbortController();
  preAborted.abort();
  const midRead = new AbortController();
  const fetch = t.mock.method(globalThis, "fetch", async () => {
    const response = Response.json(page);
    t.mock.method(response, "json", async () => {
      midRead.abort();
      return page;
    });
    return response;
  });
  await assert.rejects(list(defaults, preAborted.signal), { name: "AbortError" });
  assert.equal(fetch.mock.callCount(), 0);
  await assert.rejects(list(defaults, midRead.signal), { name: "AbortError" });
  assert.equal(fetch.mock.callCount(), 1);
});

test("console session carries the optional field recovery queue capability", async t => {
  const admin = { scopeRevision, principal: { id: "synthetic-admin", role: "admin" } } as const;
  const headers = { "X-Rete-Session-Revision": "e".repeat(32), "X-Rete-Session-Remaining-Ms": "1800000" };
  let body: unknown;
  t.mock.method(globalThis, "fetch", async () => Response.json(body, { headers }));
  for (body of [admin, { ...admin, fieldRecoveryQueueSupported: true }]) {
    const session = await readConsoleSession(new AbortController().signal);
    assert.deepEqual(session.result, { ok: true, data: body });
  }
});
