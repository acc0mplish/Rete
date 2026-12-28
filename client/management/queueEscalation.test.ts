import assert from "node:assert/strict";
import { test } from "node:test";
import type { SiteReviewQueuePage } from "../src/components/management/contracts.ts";
import { inventory } from "./inventory.ts";

const getQueue = inventory.getSiteReviewQueue!;
const request = { scopeRevision: "synthetic-scope", signal: new AbortController().signal };
const shared = { ...request, includeChanges: true, includeEscalation: true };
const newItem = { siteId: "site-new", cause: "collection-outage", affected: 2, status: "new" } as const;
const reviewedItem = { siteId: "site-reviewed", cause: "report-delay", affected: 1, status: "mine" } as const;
const basePage = {
  scopeRevision: request.scopeRevision,
  asOf: "2026-12-28T12:00:00.000Z",
  items: [newItem, reviewedItem],
} satisfies SiteReviewQueuePage;
const changeRevision = "ab".repeat(32);
const changesPage = { ...basePage, items: basePage.items.map(item => ({ ...item, changeRevision })) };

function since(ageMs: number): string {
  return new Date(Date.parse(basePage.asOf) - ageMs).toISOString();
}

function sharedPage(ageMs: number, level: "observing" | "review" | "priority") {
  return {
    ...basePage,
    items: [
      { ...newItem, changeRevision, escalation: { since: since(ageMs), level } },
      { ...reviewedItem, changeRevision, escalation: null },
    ],
  } satisfies SiteReviewQueuePage;
}

const unavailable = { ok: false, error: { status: 503, code: "unavailable" } };

test("shared queue sends both opt-in headers and accepts exact 15- and 60-minute boundaries", async t => {
  let body: SiteReviewQueuePage = sharedPage(0, "observing");
  const fetch = t.mock.method(globalThis, "fetch", async (_url: string, _options: RequestInit) => Response.json(body));

  for (const [ageMs, level] of [
    [0, "observing"],
    [899_999, "observing"],
    [900_000, "review"],
    [3_599_999, "review"],
    [3_600_000, "priority"],
  ] as const) {
    body = sharedPage(ageMs, level);
    assert.deepEqual(await getQueue(shared), { ok: true, data: body });
  }

  for (const { arguments: [url, options] } of fetch.mock.calls) {
    assert.equal(url, "/api/management/site-review-queue");
    assert.deepEqual(options, {
      credentials: "same-origin", cache: "no-store", redirect: "error", mode: "same-origin",
      signal: request.signal,
      headers: new Headers({
        Accept: "application/json", "X-Rete-Scope-Revision": request.scopeRevision,
        "X-Rete-Queue-Changes": "1", "X-Rete-Queue-Escalation": "1",
      }),
    });
  }
});

test("legacy queue responses work without escalation and fail closed when escalation is requested", async t => {
  let body: SiteReviewQueuePage = basePage;
  const fetch = t.mock.method(globalThis, "fetch", async (_url: string, _options: RequestInit) => Response.json(body));

  assert.deepEqual(await getQueue(request), { ok: true, data: basePage });
  const plainCall = fetch.mock.calls[0];
  assert.ok(plainCall);
  const plainHeaders = new Headers(plainCall.arguments[1]?.headers);
  assert.equal(plainHeaders.has("X-Rete-Queue-Escalation"), false);
  assert.equal(plainHeaders.has("X-Rete-Queue-Changes"), false);

  body = changesPage;
  const changesOnly = { ...request, includeChanges: true, includeEscalation: false };
  assert.deepEqual(await getQueue(changesOnly), { ok: true, data: changesPage });
  const changesCall = fetch.mock.calls[1];
  assert.ok(changesCall);
  const changesHeaders = new Headers(changesCall.arguments[1]?.headers);
  assert.equal(changesHeaders.has("X-Rete-Queue-Escalation"), false);
  assert.equal(changesHeaders.get("X-Rete-Queue-Changes"), "1");
  assert.deepEqual(await getQueue(shared), unavailable);

  body = sharedPage(0, "observing");
  assert.deepEqual(await getQueue(changesOnly), unavailable);
  assert.deepEqual(await getQueue(request), unavailable);
});

test("shared queue rejects missing fields, invalid timestamps, stages and private data", async t => {
  const page = sharedPage(0, "observing");
  const observation = { since: basePage.asOf, level: "observing" };
  let body: unknown;
  t.mock.method(globalThis, "fetch", async () => Response.json(body));

  for (const escalation of [
    undefined, null, [], { since: basePage.asOf }, { ...observation, level: "unknown" },
    { ...observation, since: since(-1) },
    { ...observation, since: "2026-12-28T12:00:00Z" },
    { ...observation, since: "2026-02-30T12:00:00.000Z" },
    { ...observation, since: "2026-12-28T21:00:00.000+09:00" },
    { since: since(899_999), level: "review" },
    { since: since(900_000), level: "observing" },
    { since: since(3_599_999), level: "priority" },
    { since: since(3_600_000), level: "review" },
    ...["basis", "actor_hash", "last_seen", "observation_id"].map(key => ({ ...observation, [key]: "private" })),
  ]) {
    body = { ...page, items: [{ ...newItem, changeRevision, escalation }, page.items[1]] };
    assert.deepEqual(await getQueue(shared), unavailable, JSON.stringify(escalation));
  }

  for (const escalation of [undefined, observation]) {
    body = { ...page, items: [page.items[0], { ...reviewedItem, changeRevision, escalation }] };
    assert.deepEqual(await getQueue(shared), unavailable, JSON.stringify(escalation));
  }

  body = { ...page, scopeRevision: "another-scope" };
  assert.deepEqual(await getQueue(shared), { ok: false, error: { status: 403, code: "forbidden" } });
});

test("shared queue rejects escalation without changes and preserves HTTP errors", async t => {
  let status = 400;
  const fetch = t.mock.method(globalThis, "fetch", async () => new Response(null, { status }));
  const invalidQuery = { ok: false, error: { status: 400, code: "invalid-query" } };
  assert.deepEqual(await getQueue({ ...request, includeEscalation: true }), invalidQuery);
  assert.deepEqual(await getQueue({ ...shared, includeChanges: false }), invalidQuery);
  assert.equal(fetch.mock.callCount(), 0);

  for (const [httpStatus, code] of [
    [400, "invalid-query"], [401, "unauthenticated"], [403, "forbidden"], [503, "unavailable"],
  ] as const) {
    status = httpStatus;
    assert.deepEqual(await getQueue(shared), { ok: false, error: { status, code } });
  }
});

test("shared queue rejects canceled success and preserves late access errors", async t => {
  let controller = new AbortController();
  let response = Response.json(sharedPage(0, "observing"));
  const fetch = t.mock.method(globalThis, "fetch", async () => {
    controller.abort();
    return response;
  });
  const read = () => getQueue({ ...shared, signal: controller.signal });

  await assert.rejects(read(), { name: "AbortError" });
  await assert.rejects(read(), { name: "AbortError" });
  assert.equal(fetch.mock.callCount(), 1);

  for (const [status, code] of [[401, "unauthenticated"], [403, "forbidden"]] as const) {
    controller = new AbortController();
    let canceled = false;
    response = new Response(new ReadableStream({ cancel() { canceled = true; } }), { status });
    assert.deepEqual(await read(), { ok: false, error: { status, code } });
    assert.equal(canceled, true);
  }
});
