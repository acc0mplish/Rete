import assert from "node:assert/strict";
import { test } from "node:test";
import type { AssetLookup, AssetRecord } from "../src/components/management/contracts.ts";
import { inventory } from "./inventory.ts";

const getAssetLookup = inventory.getAssetLookup!;
const id = "Device_A-1";
const asOf = "2026-12-28T12:00:00.000Z";
const siteId = "  서울 / 연구소 #1  ";
const planned = { kind: "planned", siteId, name: "현장 기기" } satisfies AssetRecord;
const active = {
  ...planned, kind: "active", generation: 2, lastReportAt: null, suspended: true,
  collectionOutage: true, event: "registered", recordedAt: asOf,
} satisfies AssetRecord;
const retired = { kind: "retired", siteId, generation: 2, retiredAt: asOf } satisfies AssetRecord;
const page = { scopeRevision: "scope", asOf, id, record: active } satisfies AssetLookup;
const request = { scopeRevision: page.scopeRevision, signal: new AbortController().signal };
const unavailable = { ok: false, error: { status: 503, code: "unavailable" } };

test("asset lookup reads exact IDs and preserves the response's site ID and future report time", async t => {
  let body: AssetLookup = page;
  const fetch = t.mock.method(globalThis, "fetch", async (_url: string, _options: RequestInit) => Response.json(body));
  for (const record of [
    null, planned, active, retired, { ...active, lastReportAt: "2026-12-29T12:00:00.000Z" },
  ]) {
    body = { ...page, record };
    assert.deepEqual(await getAssetLookup(id, request), { ok: true, data: body });
  }
  for (const call of fetch.mock.calls) {
    assert.deepEqual(call.arguments, ["/api/management/asset-lookup?device=Device_A-1", {
      credentials: "same-origin", cache: "no-store", redirect: "error", mode: "same-origin",
      signal: request.signal, headers: new Headers({ Accept: "application/json", "X-Rete-Scope-Revision": "scope" }),
    }]);
  }
  for (const invalid of ["", "a/b", "a&generation=2", "a ".repeat(2), "a".repeat(65)]) {
    assert.deepEqual(await getAssetLookup(invalid, request), {
      ok: false, error: { status: 400, code: "invalid-query" },
    });
  }
  assert.equal(fetch.mock.callCount(), 5);
});

test("asset lookup rejects malformed envelopes and records and maps a valid revision mismatch to 403", async t => {
  let body: unknown;
  t.mock.method(globalThis, "fetch", async () => Response.json(body));
  for (const invalid of [
    null, { ...page, extra: true }, { ...page, id: id.toLowerCase() },
    { ...page, scopeRevision: "" }, { ...page, scopeRevision: 1 },
    { ...page, asOf: "2026-12-28T12:00:00Z" },
    { ...page, record: undefined }, { ...page, record: [] },
    ...[
      { ...planned, name: " " }, { ...planned, siteId: " \t" }, { ...planned, generation: 1 },
      { ...active, lastReportAt: "2026-02-30T12:00:00.000Z" }, { ...active, lastReportAt: undefined },
      { ...active, recordedAt: "2026-12-28T12:00:00.000+00:00" },
      { ...active, suspended: 1 }, { ...active, collectionOutage: { active: true } },
      { ...active, event: "retired" }, { ...active, generation: 0 },
      { ...active, generation: 1.5 }, { ...active, generation: Number.MAX_SAFE_INTEGER + 1 },
      { ...retired, generation: "2" }, { ...retired, retiredAt: null }, { ...retired, name: "private" },
    ].map(record => ({ ...page, record })),
  ]) {
    body = invalid;
    assert.deepEqual(await getAssetLookup(id, request), unavailable, JSON.stringify(invalid));
  }
  body = { ...page, scopeRevision: "previous-scope" };
  assert.deepEqual(await getAssetLookup(id, request), { ok: false, error: { status: 403, code: "forbidden" } });
});

test("asset lookup preserves late authorization errors and aborts late success and ordinary errors", async t => {
  let controller: AbortController;
  let response: Response;
  t.mock.method(globalThis, "fetch", async () => {
    controller.abort();
    return response;
  });
  for (const [status, code] of [[401, "unauthenticated"], [403, "forbidden"]] as const) {
    controller = new AbortController();
    let canceled = false;
    response = new Response(new ReadableStream({ cancel() { canceled = true; } }), { status });
    assert.deepEqual(await getAssetLookup(id, { ...request, signal: controller.signal }), {
      ok: false, error: { status, code },
    });
    assert.equal(canceled, true);
  }
  for (const result of [Response.json(page), Response.json({}, { status: 404 })]) {
    controller = new AbortController();
    response = result;
    await assert.rejects(getAssetLookup(id, { ...request, signal: controller.signal }), { name: "AbortError" });
  }
});
