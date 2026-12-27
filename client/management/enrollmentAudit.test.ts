import assert from "node:assert/strict";
import { test } from "node:test";
import type { EnrollmentAuditQuery } from "../src/components/management/contracts.ts";
import { inventory } from "./inventory.ts";

const site = " 서울 + & ";
const query: EnrollmentAuditQuery = { device: "PC_1", site, action: null, cursor: null };
const request = { scopeRevision: "revision", signal: new AbortController().signal };
const row = {
  eventId: "a".repeat(64), id: query.device, siteId: site, action: "approve", actor: "system",
  recordedAt: "2026-12-27T12:00:00.123Z", fingerprintSuffix: "abcdef012345",
};
const page = { scopeRevision: request.scopeRevision, total: 1, items: [row], nextCursor: null };
const unavailable = { ok: false, error: { status: 503, code: "unavailable" } };

test("enrollment audit encodes exact filters and omits empty selections", async t => {
  let body = { ...page, total: 21 };
  const fetch = t.mock.method(globalThis, "fetch", async (_url: string, _options: RequestInit) =>
    Response.json(body));
  const filtered = { ...query, action: "approve", cursor: "opaque+/=" } as const;
  assert.deepEqual(await inventory.listEnrollmentAudit!(filtered, request), { ok: true, data: body });
  const [url, options] = fetch.mock.calls[0].arguments;
  assert.equal(url, "/api/management/enrollment-audit?device=PC_1&site=+%EC%84%9C%EC%9A%B8+%2B+%26+&action=approve&cursor=opaque%2B%2F%3D");
  assert.deepEqual(options, {
    credentials: "same-origin", cache: "no-store", redirect: "error", mode: "same-origin",
    signal: request.signal, headers: new Headers({ Accept: "application/json", "X-Rete-Scope-Revision": "revision" }),
  });
  body = page;
  assert.deepEqual(await inventory.listEnrollmentAudit!({ device: "", site: null, action: null, cursor: null }, request),
    { ok: true, data: page });
  assert.equal(fetch.mock.calls[1].arguments[0], "/api/management/enrollment-audit");
});

test("enrollment audit validates fields, exact filters and event identity", async t => {
  const invalidated = { ...row, eventId: "b".repeat(64), action: "invalidate", actor: null };
  let body: unknown = { ...page, total: 2, items: [invalidated, row] };
  t.mock.method(globalThis, "fetch", async () => Response.json(body));
  assert.deepEqual(await inventory.listEnrollmentAudit!(query, request), { ok: true, data: body });
  for (const invalid of [
    null, { ...page, scopeRevision: "" }, { ...page, extra: true },
    { ...page, total: 2, items: [row, { ...invalidated, eventId: row.eventId }] },
    ...[
      { id: "pc_1" }, { id: "PC_1-extra" }, { siteId: site.trim() }, { siteId: "  " },
      { eventId: "A".repeat(64) }, { eventId: "a".repeat(63) }, { fingerprintSuffix: "a".repeat(64) },
      { fingerprintSuffix: "ABCDEF012345" }, { action: "other" }, { actor: null }, { actor: "a/b" },
      { action: "invalidate", actor: "system" }, { action: "revoke", actor: null },
      { recordedAt: "2026-12-27T12:00:00Z" }, { recordedAt: "2026-12-27T12:00:00.123+00:00" },
      { recordedAt: "2026-02-30T12:00:00.123Z" }, { fingerprint: "private" }, { ordinal: 1 },
    ].map(change => ({ ...page, items: [{ ...row, ...change }] })),
  ]) {
    body = invalid;
    assert.deepEqual(await inventory.listEnrollmentAudit!(query, request), unavailable);
  }
  body = page;
  assert.deepEqual(await inventory.listEnrollmentAudit!({ ...query, action: "revoke" }, request), unavailable);
  body = { ...page, scopeRevision: "stale", items: null };
  assert.deepEqual(await inventory.listEnrollmentAudit!(query, request),
    { ok: false, error: { status: 403, code: "forbidden" } });
});

test("enrollment audit validates totals and page boundaries for opaque cursors", async t => {
  const rows = Array.from({ length: 21 }, (_, i) => ({ ...row, eventId: i.toString(16).padStart(64, "0") }));
  let body: unknown;
  t.mock.method(globalThis, "fetch", async () => Response.json(body));
  for (const [cursor, total, count, nextCursor, valid] of [
    [null, 0, 0, null, true],
    [null, 21, 20, "next", true],
    [null, 21, 20, null, false],
    [null, 21, 21, null, false],
    [null, 20, 20, "next", false],
    [null, 21, 20, "x".repeat(513), false],
    [null, -1, 0, null, false],
    [null, Number.MAX_SAFE_INTEGER + 1, 20, "next", false],
    ["next", 21, 1, null, true],
    ["next", 40, 20, null, true],
    ["next", 41, 20, "later", true],
    ["next", 41, 20, "next", false],
    ["next", 40, 20, "later", false],
    ["next", 21, 2, null, false],
    ["next", 20, 20, null, false],
  ] as const) {
    body = { ...page, total, items: rows.slice(0, count), nextCursor };
    assert.deepEqual(await inventory.listEnrollmentAudit!({ ...query, cursor }, request),
      valid ? { ok: true, data: body } : unavailable);
  }
});

test("enrollment audit preserves query errors and prioritizes authorization after abort", async t => {
  let response: Response;
  let controller = new AbortController();
  t.mock.method(globalThis, "fetch", async () => {
    if (response.status !== 400) controller.abort();
    return response;
  });
  for (const code of ["invalid-query", "cursor-expired"]) {
    response = Response.json({ code }, { status: 400 });
    assert.deepEqual(await inventory.listEnrollmentAudit!({ ...query, cursor: "expired" }, request),
      { ok: false, error: { status: 400, code } });
  }
  for (const [status, code] of [[401, "unauthenticated"], [403, "forbidden"]] as const) {
    controller = new AbortController();
    let canceled = false;
    response = new Response(new ReadableStream({ cancel() { canceled = true; } }), { status });
    assert.deepEqual(await inventory.listEnrollmentAudit!(query, { ...request, signal: controller.signal }),
      { ok: false, error: { status, code } });
    assert.equal(canceled, true);
  }
  controller = new AbortController();
  response = Response.json(page);
  await assert.rejects(inventory.listEnrollmentAudit!(query, { ...request, signal: controller.signal }),
    { name: "AbortError" });
});
