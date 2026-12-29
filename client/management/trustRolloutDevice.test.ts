import assert from "node:assert/strict";
import { test } from "node:test";
import type { TrustRolloutPage } from "../src/components/management/trustRolloutTypes.ts";
import { inventory } from "./inventory.ts";
import { validTrustRolloutPage } from "./trustRolloutValidation.ts";

const device = "A_1-z";
const request = { scopeRevision: "scope", signal: new AbortController().signal };
const asOf = "2026-12-29T12:00:00.000Z";
const page = {
  scopeRevision: request.scopeRevision, asOf, revision: 7, offset: 0, total: 43,
  counts: { target: 21, previous: 22, unexpected: 0, unreported: 0, stale: 0, suspended: 0, outage: 0 },
  device, matched: 1,
  items: [{ id: device, site: "서울", generation: 2, status: "target", receivedAt: asOf }],
} satisfies TrustRolloutPage;
const miss = { ...page, matched: 0, items: [] };
const invalidQuery = { ok: false, error: { status: 400, code: "invalid-query" } };
const unavailable = { ok: false, error: { status: 503, code: "unavailable" } };
const read = inventory.getTrustRollout!;

test("trust rollout sends only the exact device and retains scope totals on hits and misses", async t => {
  let body: TrustRolloutPage;
  const fetch = t.mock.method(globalThis, "fetch", async (_url: string) => Response.json(body));
  const longest = "Z".repeat(64);
  const emptyScope = {
    ...miss, device: longest, total: 0, revision: null,
    counts: { ...page.counts, target: 0, previous: 0 },
  };
  for (const data of [page, miss, emptyScope]) {
    body = data;
    assert.deepEqual(await read(0, { ...request, device: data.device }), { ok: true, data });
  }
  assert.deepEqual(fetch.mock.calls.map(call => call.arguments[0]), [
    "/api/management/trust-rollout?device=A_1-z",
    "/api/management/trust-rollout?device=A_1-z",
    "/api/management/trust-rollout?device=" + longest,
  ]);
});

test("trust rollout rejects malformed devices and incompatible options before GET", async t => {
  const fetch = t.mock.method(globalThis, "fetch", async () => Response.json(page));
  for (const invalid of ["", "A".repeat(65), "a b", "a\n", "a\r", "서울", "a/b", "a&status=target", null, 1, [device]]) {
    assert.deepEqual(await read(0, { ...request, device: invalid as string }), invalidQuery);
  }
  assert.deepEqual(await read(20, { ...request, device }), invalidQuery);
  assert.deepEqual(await read(0, { ...request, device, status: "target" }), invalidQuery);
  const explicitOffset = { ...request, device, offset: 0 };
  assert.deepEqual(await read(0, explicitOffset), invalidQuery);
  assert.equal(fetch.mock.callCount(), 0);
});

test("trust rollout rejects extra fields, incorrect echoes, matches, and rows", async t => {
  let body: unknown;
  t.mock.method(globalThis, "fetch", async () => Response.json(body));
  const { device: _device, matched: _matched, ...unfiltered } = page;
  const row = page.items[0]!;
  for (body of [
    unfiltered, { ...unfiltered, matched: 1 }, { ...unfiltered, device },
    { ...page, extra: true }, { ...page, status: "target" }, { ...page, offset: 20 },
    { ...page, device: device.toLowerCase() }, { ...page, device: null },
    ...[-1, 2, 0.5, "1", null].map(matched => ({ ...page, matched })),
    { ...page, matched: 0 }, { ...page, items: [] }, { ...page, items: [row, row] },
    { ...page, items: [{ ...row, id: device.toLowerCase() }] },
    { ...page, items: [{ ...row, id: "other" }] },
    { ...page, items: [{ ...row, extra: true }] },
    { ...page, items: [{ ...row, status: "outage", receivedAt: null }] },
    { ...page, counts: { ...page.counts, target: 0, previous: 43 } },
    { ...page, total: 1 }, { ...page, total: 0 }, { ...page, revision: null },
  ]) {
    assert.deepEqual(await read(0, { ...request, device }), unavailable, JSON.stringify(body));
  }
  body = page;
  assert.deepEqual(await read(0, request), unavailable);
  assert.deepEqual(await read(0, { ...request, status: "target" }), unavailable);
  assert.equal(validTrustRolloutPage({ ...page, offset: 20 }, 20, undefined, device), false);
  assert.equal(validTrustRolloutPage(page, 0, "target", device), false);
});

test("trust rollout rejects duplicate device metadata in raw JSON", async t => {
  let body: string;
  t.mock.method(globalThis, "fetch", async () => new Response(body));
  const raw = JSON.stringify(page);
  for (body of [
    raw.replace('"device":', '"dev\\u0069ce":"other","device":'),
    raw.replace('"matched":', '"matched":0,"matched":'),
  ]) {
    assert.deepEqual(JSON.parse(body), page);
    assert.deepEqual(await read(0, { ...request, device }), unavailable);
  }
});

test("trust rollout preserves access errors and rejects a different scope", async t => {
  let response: Response;
  t.mock.method(globalThis, "fetch", async () => response);
  for (const [status, code] of [[401, "unauthenticated"], [403, "forbidden"]] as const) {
    response = new Response("ignored", { status });
    assert.deepEqual(await read(0, { ...request, device }), { ok: false, error: { status, code } });
  }
  response = Response.json({ ...page, scopeRevision: "other-scope" });
  assert.deepEqual(await read(0, { ...request, device }), {
    ok: false, error: { status: 403, code: "forbidden" },
  });
});
