import assert from "node:assert/strict";
import { test } from "node:test";
import type { ServiceAuditSummary } from "../src/components/management/contracts.ts";
import { inventory } from "./inventory.ts";

const getSummary = inventory.getServiceAuditSummary!;
const asOf = "2026-12-28T12:00:00.000Z";
const from = "2026-12-27T12:00:00.000Z";
const empty = { ok: 0, denied: 0, invalidQuery: 0, cursorExpired: 0, returnedCount: 0, lastAt: null };
const page = {
  scopeRevision: "scope", asOf, from,
  items: [
    { ...empty, action: "inventory:read", ok: 1, returnedCount: 20, lastAt: asOf },
    { ...empty, action: "report-watches:read", denied: 1, lastAt: "2026-12-27T12:00:00.001Z" },
    { ...empty, action: "policy-evidence:read" },
  ],
} satisfies ServiceAuditSummary;
const request = { scopeRevision: page.scopeRevision, signal: new AbortController().signal };
const unavailable = { ok: false, error: { status: 503, code: "unavailable" } };

test("service audit summary reads the scoped endpoint without query or body", async t => {
  const fetch = t.mock.method(globalThis, "fetch", async (_url: string, _options: RequestInit) => Response.json(page));
  assert.deepEqual(await getSummary(request), { ok: true, data: page });
  const [url, options] = fetch.mock.calls[0].arguments;
  assert.equal(url, "/api/management/service-audit-summary");
  assert.deepEqual(options, {
    credentials: "same-origin", cache: "no-store", redirect: "error", mode: "same-origin",
    signal: request.signal, headers: new Headers({ Accept: "application/json", "X-Rete-Scope-Revision": "scope" }),
  });
});

test("service audit summary rejects malformed shapes, counts, and time windows", async t => {
  let body: unknown;
  t.mock.method(globalThis, "fetch", async () => Response.json(body));
  const [first, second, third] = page.items;
  for (const invalid of [
    null, { ...page, extra: true }, { ...page, scopeRevision: "" }, { ...page, scopeRevision: " scope " },
    { ...page, scopeRevision: 1 }, { ...page, items: [first, second] },
    { ...page, items: [first, first, third] }, { ...page, items: [second, first, third] },
    { ...page, asOf: "2026-12-28T12:00:00Z" }, { ...page, asOf: "2026-02-30T12:00:00.000Z" },
    { ...page, from: "2026-12-27T12:00:00.001Z" },
    { ...page, items: [first, second, { ...third, lastAt: asOf }] },
    ...[
      { action: "other" }, { actorHash: "private" }, { ok: -1 }, { denied: 0.5 },
      { invalidQuery: Number.MAX_SAFE_INTEGER + 1 }, { cursorExpired: "0" },
      { returnedCount: 21 }, { ok: 0, denied: 1, returnedCount: 1 }, { lastAt: null },
      { lastAt: from }, { lastAt: "2026-12-28T12:00:00.001Z" },
    ].map(change => ({ ...page, items: [{ ...first, ...change }, second, third] })),
  ]) {
    body = invalid;
    assert.deepEqual(await getSummary(request), unavailable, JSON.stringify(invalid));
  }
  body = { ...page, scopeRevision: "another-scope" };
  assert.deepEqual(await getSummary(request), { ok: false, error: { status: 403, code: "forbidden" } });
});

test("service audit summary preserves the selected site ID and requires an exact response match", async t => {
  const siteId = " 서울.A +& ";
  const selected = { ...page, siteId };
  let body: unknown = selected;
  const fetch = t.mock.method(globalThis, "fetch", async (_url: string) => Response.json(body));
  const scopedRequest = { ...request, siteId };
  assert.deepEqual(await getSummary(scopedRequest), { ok: true, data: selected });
  assert.equal(fetch.mock.calls[0].arguments[0],
    "/api/management/service-audit-summary?siteId=+%EC%84%9C%EC%9A%B8.A+%2B%26+");
  assert.deepEqual(await getSummary(request), unavailable);
  for (const invalid of [page, { ...selected, siteId: siteId.trim() },
    { ...selected, siteId: siteId.toLowerCase() }, { ...selected, siteId: 1 }]) {
    body = invalid;
    assert.deepEqual(await getSummary(scopedRequest), unavailable);
  }
  body = { ...selected, scopeRevision: "another-scope" };
  assert.deepEqual(await getSummary(scopedRequest), { ok: false, error: { status: 403, code: "forbidden" } });
});

test("service audit summary rejects invalid site IDs before sending a request", async t => {
  const fetch = t.mock.method(globalThis, "fetch", async () => Response.json(page));
  for (const siteId of ["", " \t ", "\ud800", "\udc00", null, 1]) {
    assert.deepEqual(await getSummary({ ...request, siteId: siteId as string }), {
      ok: false, error: { status: 400, code: "invalid-query" },
    });
  }
  assert.equal(fetch.mock.callCount(), 0);
});

test("service audit summary preserves late auth failures and rejects canceled success", async t => {
  let controller = new AbortController();
  let response: Response;
  t.mock.method(globalThis, "fetch", async () => {
    controller.abort();
    return response;
  });
  for (const [status, code] of [[401, "unauthenticated"], [403, "forbidden"]] as const) {
    controller = new AbortController();
    let canceled = false;
    response = new Response(new ReadableStream({ cancel() { canceled = true; } }), { status });
    assert.deepEqual(await getSummary({ ...request, signal: controller.signal }), { ok: false, error: { status, code } });
    assert.equal(canceled, true);
  }
  controller = new AbortController();
  response = Response.json(page);
  await assert.rejects(getSummary({ ...request, signal: controller.signal }), { name: "AbortError" });
});
