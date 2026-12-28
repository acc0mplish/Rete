import assert from "node:assert/strict";
import { test } from "node:test";
import type { AssetBatch } from "../src/components/management/contracts.ts";
import { inventory } from "./inventory.ts";

const getAssetBatch = inventory.getAssetBatch!;
const asOf = "2026-12-28T12:00:00.000Z";
const page = {
  scopeRevision: "synthetic-scope",
  asOf,
  items: [
    { id: "Device", record: { kind: "planned", siteId: "lab", name: "Fixture" } },
    { id: "device", record: {
      kind: "active", siteId: "lab", name: "Fixture", generation: 2,
      lastReportAt: null, suspended: false, collectionOutage: false, event: "registered", recordedAt: asOf,
    } },
    { id: "retired", record: { kind: "retired", siteId: "lab", generation: 1, retiredAt: asOf } },
    { id: "missing", record: null },
  ],
} satisfies AssetBatch;
const ids = page.items.map(item => item.id);
const request = { scopeRevision: page.scopeRevision };
const unavailable = { ok: false, error: { status: 503, code: "unavailable" } };

test("asset batch sends a snapshot of ordered case-sensitive IDs without a body", async t => {
  const requested = [...ids];
  const controller = new AbortController();
  const fetch = t.mock.method(globalThis, "fetch", async (input: Request | string | URL, init?: RequestInit) => {
    if (typeof input !== "string" || init === undefined) throw new Error("Expected URL string and fetch options");
    assert.equal(input, "/api/management/asset-batch?device=Device&device=device&device=retired&device=missing");
    assert.deepEqual(init, {
      credentials: "same-origin", cache: "no-store", redirect: "error", mode: "same-origin",
      headers: new Headers({ Accept: "application/json", "X-Rete-Scope-Revision": request.scopeRevision }),
      signal: controller.signal,
    });
    requested.splice(0, requested.length, "changed");
    return Response.json(page);
  });
  assert.deepEqual(await getAssetBatch(requested, { ...request, signal: controller.signal }), { ok: true, data: page });
  assert.equal(fetch.mock.callCount(), 1);
});

test("asset batch rejects invalid IDs locally and accepts 20 distinct IDs", async t => {
  const limit = Array.from({ length: 20 }, (_, index) => `fixture-${index}`);
  const fullPage = { ...page, items: limit.map(id => ({ id, record: null })) };
  const fetch = t.mock.method(globalThis, "fetch", async () => Response.json(fullPage));
  for (const invalid of [[], ["same", "same"], [""], ["bad\n"], ["a&generation=2"], ["x".repeat(65)],
    [...limit, "extra"], new Array<string>(1)]) {
    assert.deepEqual(await getAssetBatch(invalid, request), {
      ok: false, error: { status: 400, code: "invalid-query" },
    });
  }
  assert.equal(fetch.mock.callCount(), 0);
  assert.deepEqual(await getAssetBatch(limit, request), { ok: true, data: fullPage });
});

test("asset batch rejects malformed responses and forbids a valid stale revision", async t => {
  let body: unknown;
  t.mock.method(globalThis, "fetch", async () => Response.json(body));
  for (const invalid of [
    null, { ...page, extra: true }, { ...page, scopeRevision: " " }, { ...page, asOf: "2026-02-30T12:00:00.000Z" },
    { ...page, items: {} }, { ...page, items: page.items.slice(1) },
    { ...page, items: [...page.items].reverse() },
    ...[
      { ...page.items[0], id: "DEVICE" },
      { ...page.items[0], extra: true },
      { id: ids[0] },
      { id: ids[0], record: { kind: "retired", siteId: "lab", generation: 0, retiredAt: asOf } },
    ].map(item => ({ ...page, items: [item, ...page.items.slice(1)] })),
  ]) {
    body = invalid;
    assert.deepEqual(await getAssetBatch(ids, request), unavailable, JSON.stringify(invalid));
  }
  body = { ...page, scopeRevision: "stale-scope" };
  assert.deepEqual(await getAssetBatch(ids, request), { ok: false, error: { status: 403, code: "forbidden" } });
});

test("asset batch preserves late 401/403 and discards other late responses", async t => {
  let controller = new AbortController();
  let response: Response;
  const fetch = t.mock.method(globalThis, "fetch", async () => {
    controller.abort();
    return response;
  });
  const read = () => getAssetBatch(ids, { ...request, signal: controller.signal });
  for (const [status, code] of [[401, "unauthenticated"], [403, "forbidden"]] as const) {
    controller = new AbortController();
    let canceled = false;
    response = new Response(new ReadableStream({ cancel() { canceled = true; } }), { status });
    assert.deepEqual(await read(), { ok: false, error: { status, code } });
    assert.equal(canceled, true);
  }
  for (const lateResponse of [Response.json(page), Response.json({}, { status: 404 })]) {
    controller = new AbortController();
    response = lateResponse;
    await assert.rejects(read(), { name: "AbortError" });
  }
  await assert.rejects(read(), { name: "AbortError" });
  assert.equal(fetch.mock.callCount(), 4);
});
