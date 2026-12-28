import assert from "node:assert/strict";
import { test } from "node:test";
import type { EnrollmentExceptionEvent, EnrollmentExceptionHistory } from "../src/components/management/contracts.ts";
import { inventory, readConsoleSession } from "./inventory.ts";

const id = "planned-1";
const scopeRevision = "synthetic-scope";
const request = { scopeRevision };
const unavailable = { ok: false, error: { status: 503, code: "unavailable" } };
const forbidden = { ok: false, error: { status: 403, code: "forbidden" } };
const notFound = { ok: false, error: { status: 404, code: "not-found" } };

const save = {
  action: "save", recordedAt: "2026-12-28T00:02:00.000Z", reason: "network",
  retry: "ready", actorId: "admin_1", previousOwnerId: null,
} satisfies EnrollmentExceptionEvent;
const takeover = {
  ...save, action: "takeover", recordedAt: "2026-12-28T00:01:00.000Z",
  actorId: "admin_2", previousOwnerId: "admin_1",
} satisfies EnrollmentExceptionEvent;
const clear = {
  ...takeover, action: "clear", actorId: "admin_1", previousOwnerId: "admin_2",
} satisfies EnrollmentExceptionEvent;
const invalidate = {
  ...save, action: "invalidate", actorId: null, previousOwnerId: "admin_1",
} satisfies EnrollmentExceptionEvent;
const empty = {
  scopeRevision, id, siteId: "합성 사업장", revision: "a".repeat(64), hasMore: false, events: [],
} satisfies EnrollmentExceptionHistory;
const full = {
  ...empty, hasMore: true, events: [...Array.from({ length: 18 }, () => ({
    ...takeover, action: "save" as const, previousOwnerId: takeover.actorId,
  })), takeover, save],
};

function history(signal?: AbortSignal) {
  const read = inventory.enrollmentExceptionHistory;
  assert.ok(read);
  return read(id, { ...request, signal });
}

test("exception history sends a scoped GET and preserves server order and actor visibility", async t => {
  const signal = new AbortController().signal;
  let data: EnrollmentExceptionHistory = empty;
  const fetch = t.mock.method(globalThis, "fetch", async (_url: string, _options: RequestInit) =>
    Response.json(data));

  for (data of [
    empty,
    { ...empty, siteId: "seoul.01" },
    { ...empty, events: [clear, takeover, save] },
    { ...empty, events: [invalidate, save] },
    { ...empty, events: [{ ...takeover, actorId: null, previousOwnerId: null }, { ...save, actorId: null }] },
    { ...full, hasMore: false },
    full,
  ]) {
    assert.deepEqual(await history(signal), { ok: true, data });
    const [url, options] = fetch.mock.calls.at(-1)!.arguments;
    assert.equal(url, "/api/management/enrollment-exception-history/planned-1");
    assert.ok(options);
    assert.equal(options.method ?? "GET", "GET");
    assert.equal(options.body, undefined);
    assert.equal(options.signal, signal);
    assert.equal(options.credentials, "same-origin");
    assert.equal(options.mode, "same-origin");
    assert.equal(options.cache, "no-store");
    assert.equal(options.redirect, "error");
    const headers = new Headers(options.headers);
    assert.equal(headers.get("Accept"), "application/json");
    assert.equal(headers.get("X-Rete-Scope-Revision"), scopeRevision);
  }
});

test("exception history rejects malformed request IDs before fetch", async t => {
  const fetch = t.mock.method(globalThis, "fetch", async () => Response.json(empty));
  const read = inventory.enrollmentExceptionHistory!;
  for (const invalidId of ["", "../planned-1", "planned-1?site=other", "planned-1\n", "a".repeat(65)]) {
    assert.deepEqual(await read(invalidId, request), notFound, JSON.stringify(invalidId));
  }
  assert.equal(fetch.mock.callCount(), 0);
});

test("exception history rejects tampered envelopes and event fields", async t => {
  let data: unknown;
  t.mock.method(globalThis, "fetch", async () => Response.json(data));
  data = { ...empty, scopeRevision: "other-scope" };
  assert.deepEqual(await history(), forbidden);

  for (data of [
    null, [], { ...empty, extra: true }, { ...empty, scopeRevision: "" },
    { ...empty, id: "planned-2" }, { ...empty, siteId: "" },
    { ...empty, siteId: " \t " }, { ...empty, siteId: null },
    { ...empty, revision: "A".repeat(64) }, { ...empty, revision: empty.revision + "\n" },
    { ...empty, hasMore: "false" }, { ...empty, hasMore: undefined },
    { ...empty, hasMore: true }, { ...full, events: full.events.slice(1) },
    { ...full, events: [...full.events, save] }, { ...empty, events: {} },
    ...[
      null, [], { ...save, ordinal: 1 }, { ...save, binding: "synthetic-binding" },
      { ...save, actorHash: "a".repeat(64) }, { ...save, previousOwnerId: undefined },
      { ...save, action: "read" }, { ...save, reason: null }, { ...save, retry: "unknown" },
      { ...save, actorId: "invalid actor" }, { ...clear, previousOwnerId: 42 },
      { ...save, previousOwnerId: "admin_2" },
      { ...takeover, previousOwnerId: takeover.actorId },
      { ...invalidate, actorId: "admin_1" },
      ...["2026-02-30T00:00:00.000Z", "2026-12-28T00:00:00Z", "2026-12-28T00:00:00.000+00:00"]
        .map(recordedAt => ({ ...save, recordedAt })),
    ].map(event => ({ ...empty, events: [event] })),
  ]) {
    assert.deepEqual(await history(), unavailable, JSON.stringify(data));
  }
});

test("exception history preserves confirmed access errors even if fetch settles after abort", async t => {
  let status = 401;
  let controller = new AbortController();
  t.mock.method(globalThis, "fetch", async () => {
    controller.abort();
    return new Response("{", { status });
  });

  for (const [accessStatus, code] of [[401, "unauthenticated"], [403, "forbidden"]] as const) {
    status = accessStatus;
    controller = new AbortController();
    assert.deepEqual(await history(controller.signal), { ok: false, error: { status, code } });
    assert.equal(controller.signal.aborted, true);
  }
});

test("exception history maps endpoint and transport failures", async t => {
  let respond: () => Response;
  t.mock.method(globalThis, "fetch", async () => respond());
  for (const [status, expected] of [[404, notFound], [503, unavailable]] as const) {
    respond = () => new Response(null, { status });
    assert.deepEqual(await history(), expected);
  }
  respond = () => new Response("{");
  assert.deepEqual(await history(), unavailable);
  respond = () => { throw new TypeError("synthetic response loss"); };
  assert.deepEqual(await history(), unavailable);
});

test("exception history cancels before dispatch and discards success decoded after abort", async t => {
  const controller = new AbortController();
  const fetch = t.mock.method(globalThis, "fetch", async () => {
    const response = Response.json(full);
    t.mock.method(response, "json", async () => {
      controller.abort();
      return full;
    });
    return response;
  });

  await assert.rejects(history(controller.signal), { name: "AbortError" });
  assert.equal(fetch.mock.callCount(), 1);
  await assert.rejects(history(controller.signal), { name: "AbortError" });
  assert.equal(fetch.mock.callCount(), 1);
});

test("console session accepts the optional exception history support flag and older responses", async t => {
  const headers = { "X-Rete-Session-Revision": "b".repeat(32), "X-Rete-Session-Remaining-Ms": "1800000" };
  const admin = { scopeRevision, principal: { id: "admin_1", role: "admin" }, enrollmentExceptionSupported: true };
  let data: unknown;
  const fetch = t.mock.method(globalThis, "fetch", async (_url: string) => Response.json(data, { headers }));

  for (data of [
    { ...admin, enrollmentExceptionHistorySupported: true },
    admin,
    { scopeRevision, principal: { id: "member_1", role: "member" } },
  ]) {
    const session = await readConsoleSession();
    assert.deepEqual(session.result, { ok: true, data });
    assert.equal(fetch.mock.calls.at(-1)!.arguments[0], "/api/management/me");
  }
});
