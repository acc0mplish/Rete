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
} as const satisfies AssetBatch;
const ids = page.items.map(item => item.id);
const request = { scopeRevision: page.scopeRevision };
const unavailable = { ok: false, error: { status: 503, code: "unavailable" } };

test("asset batch sends a snapshot of ordered case-sensitive IDs without a body", async t => {
  const requested: string[] = [...ids];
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

const activeItem = page.items[1];
const activeRecord = activeItem.record;
const firstReceipt = { generation: activeRecord.generation, sequence: 3, receivedAt: asOf };
const reportedActive = { ...activeRecord, lastReportAt: "2026-12-28T11:59:00.000Z" };
const receiptRequest = { ...request, includeFirstReceipt: true } as const;

function withActiveRecord(record: unknown) {
  return { ...page, items: [page.items[0], { ...activeItem, record }, ...page.items.slice(2)] };
}

test("asset batch opts into first receipt evidence on a single mixed request", async t => {
  const reported = withActiveRecord({ ...reportedActive, firstReceipt });
  const waiting = withActiveRecord({ ...activeRecord, firstReceipt: null });
  const unknown = withActiveRecord({ ...reportedActive, firstReceipt: null });
  let body: unknown;
  const fetch = t.mock.method(globalThis, "fetch", async (input: Request | string | URL, init?: RequestInit) => {
    assert.equal(input, "/api/management/asset-batch?device=Device&device=device&device=retired&device=missing");
    assert.deepEqual(init?.headers, new Headers({
      Accept: "application/json",
      "X-Rete-Scope-Revision": request.scopeRevision,
      "X-Rete-First-Receipt": "1",
    }));
    assert.equal(init?.body, undefined);
    return Response.json(body);
  });
  // First receipt can have a later wall-clock timestamp than the latest report.
  for (const expected of [reported, waiting, unknown]) {
    body = expected;
    assert.deepEqual(await getAssetBatch(ids, receiptRequest), { ok: true, data: expected });
  }
  assert.equal(fetch.mock.callCount(), 3);
});

test("asset batch rejects missing and malformed requested first receipts", async t => {
  let body: unknown;
  t.mock.method(globalThis, "fetch", async () => Response.json(body));

  const invalidReceipts = [
    { ...firstReceipt, extra: true },
    { generation: firstReceipt.generation, sequence: firstReceipt.sequence },
    { ...firstReceipt, generation: 1 },
    { ...firstReceipt, receivedAt: "2026-02-30T12:00:00.000Z" },
    { ...firstReceipt, receivedAt: "2026-12-28T12:00:00Z" },
    ...[0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, "3"].map(sequence => ({ ...firstReceipt, sequence })),
  ];
  const invalidPages = [
    page,
    withActiveRecord({ ...activeRecord, firstReceipt }),
    ...invalidReceipts.map(receipt => withActiveRecord({ ...reportedActive, firstReceipt: receipt })),
    ...[0, 2, 3].map(index => ({
      ...page,
      items: page.items.map((item, itemIndex) => itemIndex === index
        ? { ...item, record: { ...item.record, firstReceipt: null } }
        : itemIndex === 1 ? { ...item, record: { ...activeRecord, firstReceipt: null } } : item),
    })),
  ];
  for (const invalid of invalidPages) {
    body = invalid;
    assert.deepEqual(await getAssetBatch(ids, receiptRequest), unavailable, JSON.stringify(invalid));
  }
});

test("asset batch and single lookup reject unsolicited first receipt evidence", async t => {
  let body: unknown;
  t.mock.method(globalThis, "fetch", async (_input: Request | string | URL, init?: RequestInit) => {
    assert.equal(new Headers(init?.headers).has("X-Rete-First-Receipt"), false);
    return Response.json(body);
  });
  for (const receipt of [null, firstReceipt]) {
    const record = { ...reportedActive, firstReceipt: receipt };
    body = withActiveRecord(record);
    assert.deepEqual(await getAssetBatch(ids, request), unavailable);
    body = { scopeRevision: page.scopeRevision, asOf, id: activeItem.id, record };
    assert.deepEqual(await inventory.getAssetLookup!(activeItem.id, { ...request, signal: new AbortController().signal }), unavailable);
  }
  body = { scopeRevision: page.scopeRevision, asOf, id: activeItem.id, record: activeRecord };
  assert.deepEqual(await inventory.getAssetLookup!(activeItem.id, { ...request, signal: new AbortController().signal }), { ok: true, data: body });
});
