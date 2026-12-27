import assert from "node:assert/strict";
import { test } from "node:test";
import type { SiteReviewQueuePage } from "../src/components/management/contracts.ts";
import { inventory } from "./inventory.ts";

const getQueue = inventory.getSiteReviewQueue!;
const page = {
  scopeRevision: "scope",
  asOf: "2026-12-28T12:00:00.000Z",
  items: [
    { siteId: "높음", cause: "collection-outage", affected: 3, status: "new" },
    { siteId: "𐀀", cause: "collection-outage", affected: 2, status: "new" },
    { siteId: "\uE000", cause: "collection-outage", affected: 2, status: "new" },
    { siteId: " 지연 ", cause: "report-delay", affected: 4, status: "new" },
    { siteId: "대기", cause: "collection-outage", affected: 1, status: "unclaimed" },
    { siteId: "내 담당", cause: "report-delay", affected: 1, status: "mine" },
    { siteId: "다른 담당", cause: "collection-outage", affected: 1, status: "other" },
  ],
} satisfies SiteReviewQueuePage;
const request = { scopeRevision: page.scopeRevision, signal: new AbortController().signal };
const unavailable = { ok: false, error: { status: 503, code: "unavailable" } };

test("site review queue reads the scoped endpoint without query or body", async t => {
  const fetch = t.mock.method(globalThis, "fetch", async (_url: string, _options: RequestInit) => Response.json(page));
  assert.deepEqual(await getQueue(request), { ok: true, data: page });
  const [url, options] = fetch.mock.calls[0].arguments;
  assert.equal(url, "/api/management/site-review-queue");
  assert.deepEqual(options, {
    credentials: "same-origin", cache: "no-store", redirect: "error", mode: "same-origin",
    signal: request.signal, headers: new Headers({ Accept: "application/json", "X-Rete-Scope-Revision": "scope" }),
  });
});

test("site review queue validates shape, identity, counts, timestamps and order before revision", async t => {
  let body: unknown;
  t.mock.method(globalThis, "fetch", async () => Response.json(body));
  const [first, second, third, delay, waiting, mine, other] = page.items;
  for (const invalid of [
    null, { ...page, extra: true }, { ...page, scopeRevision: 1 }, { ...page, scopeRevision: "" },
    { ...page, asOf: "2026-12-28T12:00:00Z" }, { ...page, asOf: "2026-02-30T12:00:00.000Z" },
    { ...page, asOf: "2026-12-28T21:00:00.000+09:00" }, { ...page, items: {} },
    { ...page, items: [null] }, { ...page, items: [second, first] },
    { ...page, items: [third, second] }, { ...page, items: [delay, first] },
    { ...page, items: [waiting, first] }, { ...page, items: [other, mine] },
    { ...page, items: [first, { ...mine, siteId: first.siteId }] },
    { ...page, items: [{ ...first, affected: Number.MAX_SAFE_INTEGER }, second] },
    { ...page, scopeRevision: "another-scope", items: [null] },
    ...[
      { siteId: " \t" }, { siteId: 1 }, { status: "closed" }, { cause: "offline" },
      { affected: 0 }, { affected: -1 }, { affected: 0.5 }, { affected: "1" },
      { affected: Number.MAX_SAFE_INTEGER + 1 }, { ownerActor: "private" },
    ].map(change => ({ ...page, items: [{ ...first, ...change }] })),
  ]) {
    body = invalid;
    assert.deepEqual(await getQueue(request), unavailable, JSON.stringify(invalid));
  }
  body = { ...page, scopeRevision: "another-scope" };
  assert.deepEqual(await getQueue(request), { ok: false, error: { status: 403, code: "forbidden" } });
  body = { ...page, items: [] };
  assert.deepEqual(await getQueue(request), { ok: true, data: body });
});

test("site review queue opts into exact change revisions without changing the request URL", async t => {
  const changeRevision = "ab".repeat(32);
  const changedPage = { ...page, items: page.items.map(item => ({ ...item, changeRevision })) };
  let body: unknown = changedPage;
  const fetch = t.mock.method(globalThis, "fetch", async (_url: string, _options: RequestInit) => Response.json(body));
  const optedIn = { ...request, includeChanges: true };
  assert.deepEqual(await getQueue(optedIn), { ok: true, data: changedPage });
  const [url, options] = fetch.mock.calls[0].arguments;
  assert.equal(url, "/api/management/site-review-queue");
  assert.deepEqual(options, {
    credentials: "same-origin", cache: "no-store", redirect: "error", mode: "same-origin",
    signal: request.signal, headers: new Headers({
      Accept: "application/json", "X-Rete-Scope-Revision": "scope", "X-Rete-Queue-Changes": "1",
    }),
  });

  assert.deepEqual(await getQueue(request), unavailable);
  const optedOut = { ...request, includeChanges: false };
  assert.deepEqual(await getQueue(optedOut), unavailable);
  assert.equal(new Headers(fetch.mock.calls[2].arguments[1].headers).has("X-Rete-Queue-Changes"), false);
  body = page;
  assert.deepEqual(await getQueue(optedOut), { ok: true, data: page });
  assert.deepEqual(await getQueue(optedIn), unavailable);

  for (const change of [
    { changeRevision: undefined }, { changeRevision: null }, { changeRevision: changeRevision.toUpperCase() },
    { changeRevision: changeRevision.slice(1) }, { changeRevision: changeRevision + "\n" },
    { changeRevision: "g".repeat(64) }, { basis: "private" }, { revision: changeRevision },
  ]) {
    body = { ...changedPage, items: changedPage.items.map((item, index) =>
      index === changedPage.items.length - 1 ? { ...item, ...change } : item) };
    assert.deepEqual(await getQueue(optedIn), unavailable, JSON.stringify(change));
  }
  body = { ...changedPage, scopeRevision: "another-scope" };
  assert.deepEqual(await getQueue(optedIn), { ok: false, error: { status: 403, code: "forbidden" } });
  body = { ...changedPage, items: [] };
  assert.deepEqual(await getQueue(optedIn), { ok: true, data: body });
});

test("site review queue preserves late auth failures and rejects canceled success", async t => {
  let controller = new AbortController();
  let response: Response;
  const fetch = t.mock.method(globalThis, "fetch", async () => {
    controller.abort();
    return response;
  });
  for (const [status, code] of [[401, "unauthenticated"], [403, "forbidden"]] as const) {
    controller = new AbortController();
    let canceled = false;
    response = new Response(new ReadableStream({ cancel() { canceled = true; } }), { status });
    assert.deepEqual(await getQueue({ ...request, signal: controller.signal }), { ok: false, error: { status, code } });
    assert.equal(canceled, true);
  }
  controller = new AbortController();
  response = Response.json(page);
  await assert.rejects(getQueue({ ...request, signal: controller.signal }), { name: "AbortError" });
  await assert.rejects(getQueue({ ...request, signal: controller.signal }), { name: "AbortError" });
  assert.equal(fetch.mock.callCount(), 3);
});
