import assert from "node:assert/strict";
import { test } from "node:test";
import type { ReportWatchAuditQuery } from "../src/components/management/contracts.ts";
import { inventory } from "./inventory.ts";

const id = "pc1";
const operationId = "01234567-89ab-4def-8012-3456789abcde";
const query: ReportWatchAuditQuery = { operationId: "", state: null, cursor: null };
const request = { scopeRevision: "scope", signal: new AbortController().signal };
const waiting = { operationId, state: "waiting", actor: "self", recordedAt: "2026-12-27T12:00:01.000Z", sequence: null };
const received = { ...waiting, state: "received", actor: "system", recordedAt: "2026-12-27T12:00:00.000Z", sequence: 1 };
const page = {
  scopeRevision: request.scopeRevision, id, generation: 1, revision: "a".repeat(64),
  total: 2, items: [received, waiting], nextCursor: null,
};
const unavailable = { ok: false, error: { status: 503, code: "unavailable" } };

test("report watch audit sends a scoped read and encodes only selected filters", async t => {
  let body: unknown = page;
  const fetch = t.mock.method(globalThis, "fetch", async (_url: string, _options: RequestInit) => Response.json(body));
  assert.deepEqual(await inventory.listReportWatchAudit!(id, query, request), { ok: true, data: page });
  assert.equal(fetch.mock.calls[0].arguments[0], "/api/management/report-watch-audit/pc1");
  const filtered = { operationId, state: "received", cursor: null } as const;
  body = { ...page, total: 1, items: [received] };
  assert.deepEqual(await inventory.listReportWatchAudit!(id, filtered, request), { ok: true, data: body });
  const [url, options] = fetch.mock.calls[1].arguments;
  assert.equal(url, "/api/management/report-watch-audit/pc1?operationId=" + operationId + "&state=received");
  assert.deepEqual(options, {
    credentials: "same-origin", cache: "no-store", redirect: "error", mode: "same-origin",
    signal: request.signal, headers: new Headers({ Accept: "application/json", "X-Rete-Scope-Revision": "scope" }),
  });
  body = { ...page, total: 21, items: [received] };
  assert.deepEqual(await inventory.listReportWatchAudit!(id, { ...query, cursor: "opaque+/=" }, request),
    { ok: true, data: body });
  assert.equal(fetch.mock.calls[2].arguments[0], "/api/management/report-watch-audit/pc1?cursor=opaque%2B%2F%3D");
  assert.deepEqual(await inventory.listReportWatchAudit!("pc/1", query, request),
    { ok: false, error: { status: 404, code: "not-found" } });
  assert.equal(fetch.mock.callCount(), 3);
});

test("report watch audit validates DTOs, transitions and filter intersections", async t => {
  let body: unknown = page;
  t.mock.method(globalThis, "fetch", async () => Response.json(body));
  for (const invalid of [
    null, { ...page, extra: true }, { ...page, id: "pc/1" }, { ...page, generation: 0 },
    { ...page, revision: "A".repeat(64) }, { ...page, items: [waiting, waiting] },
    { ...page, items: [waiting, { ...waiting, actor: "system" }] },
    { ...page, items: [received, { ...waiting, sequence: 1 }] },
    ...[
      { sequence: 0 }, { sequence: null }, { sequence: Number.MAX_SAFE_INTEGER + 1 },
      { actor: "self" }, { state: "other" }, { operationId: operationId.toUpperCase() },
      { recordedAt: "2026-02-30T12:00:00.000Z" }, { recordedAt: "2026-12-27T12:00:00Z" },
      { recordedAt: "2026-12-27T12:00:00.000+00:00" }, { actorHash: "private" }, { ordinal: 1 },
      { state: "expired" }, { state: "interrupted" },
    ].map(change => ({ ...page, items: [{ ...received, ...change }, waiting] })),
  ]) {
    body = invalid;
    assert.deepEqual(await inventory.listReportWatchAudit!(id, query, request), unavailable);
  }
  body = page;
  assert.deepEqual(await inventory.listReportWatchAudit!(id, { ...query, operationId, state: "received" }, request), unavailable);
  assert.deepEqual(await inventory.listReportWatchAudit!(id, { ...query, operationId: operationId.replace(/^0/, "1") }, request), unavailable);
  for (const [state, actor] of [["cancelled", "admin"], ["expired", "system"], ["interrupted", "system"]]) {
    body = { ...page, items: [{ ...waiting, state, actor }, waiting] };
    assert.deepEqual(await inventory.listReportWatchAudit!(id, query, request), { ok: true, data: body });
  }
  body = { ...page, id: "pc2", generation: 2, revision: "b".repeat(64) };
  assert.deepEqual(await inventory.listReportWatchAudit!(id, query, request), { ok: true, data: body });
  body = { ...page, scopeRevision: "prior-session", items: null };
  assert.deepEqual(await inventory.listReportWatchAudit!(id, query, request),
    { ok: false, error: { status: 403, code: "forbidden" } });
});

test("report watch audit validates page size and opaque continuations", async t => {
  const rows = Array.from({ length: 21 }, (_, index) => ({
    ...waiting, operationId: operationId.slice(0, -2) + index.toString(16).padStart(2, "0"),
  }));
  let body: unknown;
  t.mock.method(globalThis, "fetch", async () => Response.json(body));
  for (const [cursor, total, count, nextCursor, valid] of [
    [null, 0, 0, null, true], [null, 21, 20, "next", true], [null, 21, 21, null, false],
    [null, 21, 20, null, false], [null, 20, 20, "next", false], [null, 21, 20, "x".repeat(513), false],
    [null, -1, 0, null, false], [null, Number.MAX_SAFE_INTEGER + 1, 20, "next", false],
    ["next", 21, 1, null, true], ["next", 21, 0, null, false], ["next", 40, 20, null, true],
    ["next", 41, 20, "later", true], ["next", 41, 20, "next", false], ["next", 40, 20, "later", false],
  ] as const) {
    body = { ...page, total, items: rows.slice(0, count), nextCursor };
    assert.deepEqual(await inventory.listReportWatchAudit!(id, { ...query, cursor }, request),
      valid ? { ok: true, data: body } : unavailable);
  }
});

test("report watch audit preserves cursor and late authorization errors", async t => {
  let response = Response.json({ code: "cursor-expired" }, { status: 400 });
  let controller = new AbortController();
  t.mock.method(globalThis, "fetch", async () => {
    if (response.status !== 400) controller.abort();
    return response;
  });
  assert.deepEqual(await inventory.listReportWatchAudit!(id, { ...query, cursor: "old" }, request),
    { ok: false, error: { status: 400, code: "cursor-expired" } });
  for (const [status, code] of [[401, "unauthenticated"], [403, "forbidden"]] as const) {
    controller = new AbortController();
    let canceled = false;
    response = new Response(new ReadableStream({ cancel() { canceled = true; } }), { status });
    assert.deepEqual(await inventory.listReportWatchAudit!(id, query, { ...request, signal: controller.signal }),
      { ok: false, error: { status, code } });
    assert.equal(canceled, true);
  }
  controller = new AbortController();
  response = Response.json(page);
  await assert.rejects(inventory.listReportWatchAudit!(id, query, { ...request, signal: controller.signal }),
    { name: "AbortError" });
});
