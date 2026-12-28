import assert from "node:assert/strict";
import { test } from "node:test";
import type { EnrollmentCodeSummary } from "../src/components/management/contracts.ts";
import { inventory } from "./inventory.ts";

const read = inventory.enrollmentCodeSummary!;
const request = { scopeRevision: "fixture-scope" };
const summary = {
  ...request,
  organizationId: "합성 조직",
  asOf: "2026-12-28T12:00:00.123Z",
  items: [
    { id: "asset-Z", siteId: "합성 사업장 A", state: "none" },
    { id: "asset-A", siteId: "합성 사업장 B", state: "pending" },
    { id: "asset-3", siteId: "합성 사업장 A", state: "consumed" },
    { id: "asset-2", siteId: "합성 사업장 A", state: "elapsed" },
    { id: "asset-1", siteId: "합성 사업장 A", state: "inactive" },
    { id: "asset-0", siteId: "합성 사업장 A", state: "unavailable" },
  ],
} satisfies EnrollmentCodeSummary;
const ids = summary.items.map(item => item.id);
const failure = (status: number, code: string) => ({ ok: false, error: { status, code } });
const unavailable = failure(503, "unavailable");

test("summary sends only the ordered device IDs in one scoped GET and snapshots the caller array", async t => {
  const signal = new AbortController().signal;
  const candidates = [...ids];
  const fetch = t.mock.method(globalThis, "fetch", async (_url: string, _options: RequestInit) => {
    candidates.reverse();
    return Response.json(summary);
  });

  assert.deepEqual(await read(candidates, { ...request, signal }), { ok: true, data: summary });
  assert.equal(fetch.mock.callCount(), 1);
  const [url, options] = fetch.mock.calls[0].arguments;
  assert.equal(url, "/api/management/enrollment-code-summary?" + ids.map(id => "device=" + id).join("&"));
  assert.ok(options !== undefined);
  assert.equal(options.method ?? "GET", "GET");
  assert.equal(options.body, undefined);
  assert.equal(options.signal, signal);
  assert.equal(options.credentials, "same-origin");
  assert.equal(options.mode, "same-origin");
  assert.equal(options.cache, "no-store");
  assert.equal(options.redirect, "error");
  assert.deepEqual([...new Headers(options.headers)], [
    ["accept", "application/json"],
    ["x-rete-scope-revision", request.scopeRevision],
  ]);
});

test("summary accepts 1 and 20 candidates and rejects invalid batches before fetch", async t => {
  const candidates = Array.from({ length: 21 }, (_, index) => "fixture-" + index);
  let items: EnrollmentCodeSummary["items"] = [];
  const fetch = t.mock.method(globalThis, "fetch", async () => Response.json({ ...summary, items }));
  for (const count of [1, 20]) {
    const selected = candidates.slice(0, count);
    items = selected.map(id => ({ id, siteId: "합성 사업장", state: "pending" }));
    assert.deepEqual(await read(selected, request), { ok: true, data: { ...summary, items } });
  }
  for (const invalid of [[], candidates, [ids[0], ids[0]], [""], ["asset&A"], ["../asset"], ["x".repeat(65)]]) {
    assert.deepEqual(await read(invalid, request), failure(400, "invalid-query"), JSON.stringify(invalid));
  }
  assert.deepEqual(await read(ids, { scopeRevision: " " }), failure(403, "forbidden"));
  assert.equal(fetch.mock.callCount(), 2);
});

test("summary requires exact DTO keys, canonical UTC milliseconds, and one row per ID in order", async t => {
  let reply: unknown;
  t.mock.method(globalThis, "fetch", async () => Response.json(reply));
  const [first, second, ...rest] = summary.items;
  for (const invalid of [
    null, [], { ...summary, items: null }, { ...summary, items: [first] },
    { ...summary, items: [...summary.items, first] },
    { ...summary, items: [second, first, ...rest] },
    { ...summary, items: [first, first, ...rest] },
    { ...summary, organizationId: " " }, { ...summary, scopeRevision: undefined },
    { ...summary, asOf: "2026-12-28T12:00:00Z" },
    { ...summary, asOf: "2026-02-30T12:00:00.123Z" },
    { ...summary, asOf: "2026-12-28T21:00:00.123+09:00" },
    ...[
      null, { ...first, id: "other" }, { ...first, siteId: " " },
      { ...first, state: undefined }, { ...first, state: "unknown" },
    ].map(item => ({ ...summary, items: [item, second, ...rest] })),
  ]) {
    reply = invalid;
    assert.deepEqual(await read(ids, request), unavailable, JSON.stringify(invalid));
  }

  for (const key of ["code", "key", "spki", "fingerprint", "actorHash", "issuedAt", "revision", "extra"]) {
    reply = { ...summary, [key]: "synthetic-extra-field" };
    assert.deepEqual(await read(ids, request), unavailable, "unexpected summary field " + key);
    reply = { ...summary, items: [{ ...first, [key]: "synthetic-extra-field" }, second, ...rest] };
    assert.deepEqual(await read(ids, request), unavailable, "unexpected item field " + key);
  }

  reply = { ...summary, scopeRevision: "fixture-stale" };
  assert.deepEqual(await read(ids, request), failure(403, "forbidden"));
});

test("summary maps HTTP, parse, and network errors without returning data", async t => {
  let respond: () => Response;
  t.mock.method(globalThis, "fetch", async () => respond());
  for (const [status, code] of [
    [400, "invalid-query"], [401, "unauthenticated"], [403, "forbidden"],
    [404, "not-found"], [503, "unavailable"],
  ] as const) {
    respond = () => Response.json({ code: "invalid-enrollment-code" }, { status });
    assert.deepEqual(await read(ids, request), failure(status, code));
  }
  respond = () => new Response("{");
  assert.deepEqual(await read(ids, request), unavailable);
  respond = () => { throw new TypeError("synthetic network error"); };
  assert.deepEqual(await read(ids, request), unavailable);
});

test("summary skips pre-aborted fetches and discards canceled successes and non-auth errors", async t => {
  let controller = new AbortController();
  let respond: () => Response = () => Response.json(summary);
  const fetch = t.mock.method(globalThis, "fetch", async () => {
    controller.abort();
    return respond();
  });

  controller.abort();
  await assert.rejects(read(ids, { ...request, signal: controller.signal }), { name: "AbortError" });
  assert.equal(fetch.mock.callCount(), 0);
  for (const status of [200, 404]) {
    controller = new AbortController();
    respond = () => Response.json(summary, { status });
    await assert.rejects(read(ids, { ...request, signal: controller.signal }), { name: "AbortError" });
  }
});

test("summary preserves 401 and 403 after cancellation and cancels unread auth bodies", async t => {
  let controller: AbortController;
  let response: Response;
  t.mock.method(globalThis, "fetch", async () => {
    controller.abort();
    return response;
  });

  for (const [status, code] of [[401, "unauthenticated"], [403, "forbidden"]] as const) {
    controller = new AbortController();
    let bodyCanceled = false;
    response = new Response(new ReadableStream({ cancel() { bodyCanceled = true; } }), { status });
    assert.deepEqual(await read(ids, { ...request, signal: controller.signal }), failure(status, code));
    assert.equal(bodyCanceled, true);
  }
});
