import assert from "node:assert/strict";
import { test } from "node:test";
import type { BatchHistoryQuery } from "../src/components/management/contracts.ts";
import { inventory } from "./inventory.ts";

const list = inventory.listWatchBatches!;
const endpoint = "/api/management/report-watch-history";
const scopeRevision = "scope";
const request = { scopeRevision };
const query: BatchHistoryQuery = { device: null, cursor: null };
const cursor = "payload." + "a".repeat(43);
const unavailable = { ok: false, error: { status: 503, code: "unavailable" } };

const items = Array.from({ length: 21 }, (_, index) => ({
  operationId: `12345678-abcd-4abc-8abc-${String(index).padStart(12, "0")}`,
  startedAt: "2026-12-27T00:00:00.000Z",
  targetCount: 1,
  snapshotHash: "a".repeat(64),
}));
const first = { scopeRevision, total: 21, items: items.slice(0, 20), nextCursor: cursor };
const last = { scopeRevision, total: 21, items: items.slice(20), nextCursor: null };
const single = { ...last, total: 1, items: items.slice(0, 1) };

test("batch history reads scoped device results and a 20+1 continuation", async t => {
  const signal = new AbortController().signal;
  const fetch = t.mock.method(globalThis, "fetch", async (url: string, _init: RequestInit) =>
    Response.json(url.includes("cursor=") ? last : first));
  const search = { ...query, device: "pc_1-N" };
  assert.deepEqual(await list(search, { ...request, signal }), { ok: true, data: first });
  assert.deepEqual(await list({ ...search, cursor }, request), { ok: true, data: last });
  const [[firstUrl, init], [nextUrl]] = fetch.mock.calls.map(call => call.arguments);
  assert.equal(firstUrl, endpoint + "?device=pc_1-N");
  assert.equal(nextUrl, endpoint + "?device=pc_1-N&cursor=" + cursor);
  assert.equal(init.method ?? "GET", "GET");
  assert.equal(init.body, undefined);
  assert.equal(init.signal, signal);
  assert.equal(init.credentials, "same-origin");
  assert.equal(init.cache, "no-store");
  assert.equal(init.redirect, "error");
  assert.equal(init.mode, "same-origin");
  const headers = new Headers(init.headers);
  assert.equal(headers.get("X-Rete-Scope-Revision"), scopeRevision);
  assert.equal(headers.get("Accept"), "application/json");
});

test("batch history validates queries locally and omits null parameters", async t => {
  const empty = { scopeRevision, total: 0, items: [], nextCursor: null };
  const fetch = t.mock.method(globalThis, "fetch", async (_url: string) => Response.json(empty));
  for (const bad of [
    null, { device: null }, { ...query, extra: "field" }, { ...query, cursor: 1 }, { ...query, cursor: "" },
    ...["", "pc/1", "pc 1", "pc\n", "a".repeat(65)].map(device => ({ ...query, device })),
    ...["", "all", "Waiting", null, ["waiting", "received"]].map(state => ({ ...query, state })),
  ]) {
    assert.deepEqual(await list(bad as BatchHistoryQuery, request), {
      ok: false, error: { status: 400, code: "invalid-query" },
    });
  }
  for (const bad of [" ", "missing-dot", "." + "a".repeat(43), "a." + "a".repeat(42), cursor + "=", "a".repeat(469) + "." + "a".repeat(43)]) {
    assert.deepEqual(await list({ ...query, cursor: bad }, request), {
      ok: false, error: { status: 400, code: "cursor-expired" },
    });
  }
  const aborted = new AbortController();
  aborted.abort();
  await assert.rejects(list(query, { ...request, signal: aborted.signal }), { name: "AbortError" });
  assert.equal(fetch.mock.callCount(), 0);
  assert.deepEqual(await list(query, request), { ok: true, data: empty });
  assert.equal(fetch.mock.calls[0].arguments[0], endpoint);
});

test("batch history sends state on every page and requires an exact response echo", async t => {
  let response: unknown;
  const fetch = t.mock.method(globalThis, "fetch", async (_url: string) => Response.json(response));
  for (const state of [
    "waiting", "received", "expired", "interrupted", "cancelled", "suspended", "busy", "attention",
  ] as const) {
    const search = { ...query, device: "pc_1-N", state };
    response = { ...first, state };
    assert.deepEqual(await list(search, request), { ok: true, data: response });
    assert.equal(fetch.mock.calls.at(-1)?.arguments[0], endpoint + "?device=pc_1-N&state=" + state);
    response = { ...last, state };
    assert.deepEqual(await list({ ...search, cursor }, request), { ok: true, data: response });
    assert.equal(fetch.mock.calls.at(-1)?.arguments[0], endpoint + "?device=pc_1-N&cursor=" + cursor + "&state=" + state);
  }

  for (response of [single, { ...single, state: "received" }, { ...single, state: null }]) {
    assert.deepEqual(await list({ ...query, state: "attention" }, request), unavailable);
  }
  response = { ...single, state: "attention" };
  assert.deepEqual(await list(query, request), unavailable);
});

test("batch history rejects invalid page shapes, values, sort order and cursor transitions", async t => {
  let data: unknown;
  t.mock.method(globalThis, "fetch", async () => Response.json(data));
  const row = items[0];
  for (data of [
    null, [], { ...single, extra: true }, { ...single, scopeRevision: null },
    { ...single, scopeRevision: "" }, { ...single, total: -1 }, { ...single, total: 1.5 },
    { ...single, total: Number.MAX_SAFE_INTEGER + 1 }, { ...single, items: {} },
    { ...single, items: [null] }, { ...single, items: [{ ...row, extra: true }] },
    { ...single, items: [{ ...row, operationId: row.operationId.toUpperCase() }] },
    { ...single, items: [{ ...row, startedAt: "2026-02-30T00:00:00.000Z" }] },
    { ...single, items: [{ ...row, startedAt: "2026-12-27T00:00:00Z" }] },
    { ...single, items: [{ ...row, targetCount: 0 }] }, { ...single, items: [{ ...row, targetCount: 101 }] },
    { ...single, items: [{ ...row, snapshotHash: "A".repeat(64) }] },
    { ...single, items: [{ ...row, snapshotHash: "a".repeat(63) }] },
    { ...single, total: 2, items: [row, row] },
    { ...single, total: 2, items: [items[1], row] },
    { ...single, total: 2, items: [row, { ...items[1], startedAt: "2026-12-28T00:00:00.000Z" }] },
    { ...first, nextCursor: null }, { ...first, nextCursor: "bad" },
    { ...first, items }, { ...first, total: 20 }, { ...first, items: first.items.slice(1) },
  ]) {
    assert.deepEqual(await list(query, request), unavailable);
  }
  data = { ...single, scopeRevision: "other" };
  assert.deepEqual(await list(query, request), { ok: false, error: { status: 403, code: "forbidden" } });
  for (data of [single, { ...last, items: [] }, { ...first, total: 41 }, { ...first, nextCursor: "next." + "a".repeat(43) }]) {
    assert.deepEqual(await list({ ...query, cursor }, request), unavailable);
  }
});

test("batch history handles cursor expiry and gives status-only access errors priority over abort", async t => {
  let status = 400;
  let abort: AbortController | undefined;
  t.mock.method(globalThis, "fetch", async () => {
    abort?.abort();
    if (status === 200) return Response.json(single);
    return Response.json({ code: status === 400 ? "cursor-expired" : "no-membership" }, { status });
  });
  assert.deepEqual(await list({ ...query, cursor }, request), {
    ok: false, error: { status: 400, code: "cursor-expired" },
  });
  for (const [accessStatus, code] of [[401, "unauthenticated"], [403, "forbidden"]] as const) {
    status = accessStatus;
    abort = new AbortController();
    assert.deepEqual(await list(query, { ...request, signal: abort.signal }), {
      ok: false, error: { status, code },
    });
  }
  status = 200;
  abort = new AbortController();
  await assert.rejects(list(query, { ...request, signal: abort.signal }), { name: "AbortError" });
});
