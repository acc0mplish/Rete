import assert from "node:assert/strict";
import { test } from "node:test";
import type { OnboardingQuery } from "../src/components/management/contracts.ts";
import { inventory } from "./inventory.ts";

const query: OnboardingQuery = { q: "PC", site: "서울 + &", stage: "planned", cursor: null };
const request = { scopeRevision: "rev-1", signal: new AbortController().signal };
const planned = {
  id: "PC_01", name: "  Planned PC  ", siteId: query.site, generation: null,
  stage: "planned", collectionOutage: true,
};
const awaiting = { ...planned, id: "pc_02", generation: 1, stage: "awaiting", collectionOutage: false };
const suspended = { ...awaiting, id: "pc_03", generation: 2, stage: "suspended" };
const page = { scopeRevision: request.scopeRevision, total: 1, items: [planned], nextCursor: null };
const unavailable = { ok: false, error: { status: 503, code: "unavailable" } };
const counts = {
  planned: { outage: 1, unflagged: 0 },
  awaiting: { outage: 0, unflagged: 1 },
  suspended: { outage: 0, unflagged: 1 },
};

test("onboarding requests encode filters and preserve scope and configured names", async t => {
  let body = { ...page, total: 21 };
  const fetch = t.mock.method(globalThis, "fetch", async (_url: string, _options: RequestInit) =>
    Response.json(body));
  const filtered = { ...query, cursor: "opaque+/=?" };
  assert.deepEqual(await inventory.listOnboarding!(filtered, request), { ok: true, data: body });
  const [url, options] = fetch.mock.calls[0].arguments;
  assert.equal(url, "/api/management/onboarding?q=PC&site=%EC%84%9C%EC%9A%B8+%2B+%26&stage=planned&cursor=opaque%2B%2F%3D%3F");
  assert.deepEqual(options, {
    credentials: "same-origin", cache: "no-store", redirect: "error", mode: "same-origin",
    signal: request.signal, headers: new Headers({ Accept: "application/json", "X-Rete-Scope-Revision": "rev-1" }),
  });
  body = page;
  assert.deepEqual(await inventory.listOnboarding!({ q: "", site: null, stage: null, cursor: null }, request),
    { ok: true, data: page });
  assert.equal(fetch.mock.calls[1].arguments[0], "/api/management/onboarding");
});

test("onboarding rejects extra fields, unsorted rows and invalid row values", async t => {
  let body: unknown = page;
  t.mock.method(globalThis, "fetch", async () => Response.json(body));
  const mixed = { ...query, stage: null };
  body = { ...page, total: 3, items: [planned, awaiting, suspended] };
  assert.deepEqual(await inventory.listOnboarding!(mixed, request), { ok: true, data: body });
  for (const invalid of [
    null, { ...page, scopeRevision: undefined }, { ...page, extra: true },
    { ...page, total: 2, items: [planned, planned] },
    { ...page, total: 2, items: [awaiting, planned] },
    ...[
      { id: "pc/1" }, { id: "different" }, { name: "" }, { siteId: "outside" }, { siteId: "" },
      { stage: "unknown" }, { generation: 1 }, { collectionOutage: 1 }, { owner: "private" },
    ].map(change => ({ ...page, items: [{ ...planned, ...change }] })),
    ...[null, 0, 1.5, Number.MAX_SAFE_INTEGER + 1].map(generation =>
      ({ ...page, items: [{ ...awaiting, generation }] })),
  ]) {
    body = invalid;
    assert.deepEqual(await inventory.listOnboarding!(mixed, request), unavailable);
  }
  body = { ...page, items: [awaiting] };
  assert.deepEqual(await inventory.listOnboarding!(query, request), unavailable);
  body = { ...page, scopeRevision: "stale", items: null };
  assert.deepEqual(await inventory.listOnboarding!(query, request),
    { ok: false, error: { status: 403, code: "forbidden" } });
});

test("onboarding validates totals and page boundaries for opaque cursors", async t => {
  const rows = Array.from({ length: 21 }, (_, i) => ({ ...planned, id: `PC_${String(i).padStart(2, "0")}` }));
  let body: unknown;
  t.mock.method(globalThis, "fetch", async () => Response.json(body));
  for (const [cursor, total, count, nextCursor, valid] of [
    [null, 0, 0, null, true],
    [null, 21, 20, "next", true],
    [null, 21, 20, null, false],
    [null, 21, 21, null, false],
    [null, 20, 20, "next", false],
    [null, 21, 20, "x".repeat(513), false],
    ["next", 21, 1, null, true],
    ["next", 40, 20, null, true],
    ["next", 41, 20, "later", true],
    ["next", 41, 20, "next", false],
    ["next", 40, 20, "later", false],
    ["next", 21, 2, null, false],
    ["next", 20, 20, null, false],
  ] as const) {
    body = { ...page, total, items: rows.slice(0, count), nextCursor };
    assert.deepEqual(await inventory.listOnboarding!({ ...query, cursor }, request),
      valid ? { ok: true, data: body } : unavailable);
  }
});

test("onboarding requires six valid counts only for explicit collection filters", async t => {
  let body: unknown = { ...page, counts };
  t.mock.method(globalThis, "fetch", async () => Response.json(body));
  const filtered = { ...query, collection: "all" } as const;
  assert.deepEqual(await inventory.listOnboarding!(query, request), unavailable);
  assert.deepEqual(await inventory.listOnboarding!(filtered, request), { ok: true, data: body });
  assert.deepEqual(await inventory.listOnboarding!({ ...filtered, collection: "outage" }, request),
    { ok: true, data: body });

  body = { ...page, counts, total: 0, items: [] };
  assert.deepEqual(await inventory.listOnboarding!({ ...filtered, collection: "unflagged" }, request),
    { ok: true, data: body });
  body = { ...page, counts, total: 3, items: [planned, awaiting, suspended] };
  assert.deepEqual(await inventory.listOnboarding!({ ...filtered, stage: null }, request),
    { ok: true, data: body });

  for (const invalid of [
    undefined, null, { ...counts, retired: counts.planned },
    { ...counts, suspended: undefined },
    { ...counts, planned: { ...counts.planned, extra: 0 } },
    { ...counts, planned: { outage: 0, unflagged: 1 } },
    { ...counts, awaiting: { outage: Number.MAX_SAFE_INTEGER - 1, unflagged: 0 } },
    ...[-1, 1.5, Number.MAX_SAFE_INTEGER + 1, "1"].map(outage =>
      ({ ...counts, planned: { ...counts.planned, outage } })),
  ]) {
    body = { ...page, counts: invalid };
    assert.deepEqual(await inventory.listOnboarding!(filtered, request), unavailable);
  }
  body = { ...page, counts: { ...counts, planned: { outage: 2, unflagged: 0 } } };
  assert.deepEqual(await inventory.listOnboarding!(filtered, request), unavailable);
  body = { ...page, counts: { ...counts, planned: { outage: 1, unflagged: 1 } } };
  assert.deepEqual(await inventory.listOnboarding!({ ...filtered, collection: "unflagged" }, request),
    unavailable);
});

test("onboarding validates the response against the query sent before caller mutation", async t => {
  const filtered = { ...query, collection: "outage" as OnboardingQuery["collection"] };
  const body = { ...page, counts };
  const fetch = t.mock.method(globalThis, "fetch", async (_url: string) => {
    await Promise.resolve();
    filtered.collection = "unflagged";
    filtered.q = "different";
    return Response.json(body);
  });
  assert.deepEqual(await inventory.listOnboarding!(filtered, request), { ok: true, data: body });
  assert.equal(new URL(fetch.mock.calls[0].arguments[0], "https://example.test").searchParams.get("collection"),
    "outage");
});

test("onboarding preserves cursor errors and authorization failures after abort", async t => {
  let status = 400;
  let controller = new AbortController();
  t.mock.method(globalThis, "fetch", async () => {
    if (status === 400) return Response.json({ code: "cursor-expired" }, { status });
    controller.abort();
    return Response.json({ code: "cursor-expired" }, { status });
  });
  const readBody = t.mock.method(Response.prototype, "json");
  assert.deepEqual(await inventory.listOnboarding!({ ...query, cursor: "expired" }, request),
    { ok: false, error: { status: 400, code: "cursor-expired" } });
  for (const [failure, code] of [[401, "unauthenticated"], [403, "forbidden"]] as const) {
    status = failure;
    controller = new AbortController();
    assert.deepEqual(await inventory.listOnboarding!({ ...query, collection: "all" },
      { ...request, signal: controller.signal }),
      { ok: false, error: { status, code } });
  }
  assert.equal(readBody.mock.callCount(), 1);
});
