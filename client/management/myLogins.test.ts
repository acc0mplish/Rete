import assert from "node:assert/strict";
import { test } from "node:test";
import type { MyLoginsPage } from "../src/components/management/contracts.ts";
import { inventory } from "./inventory.ts";

const myLogins = inventory.myLogins!;
const request = {
  scopeRevision: "fixture-scope", sessionRevision: "a".repeat(32), signal: new AbortController().signal,
};
const before: MyLoginsPage = {
  scopeRevision: request.scopeRevision, revision: "b".repeat(64),
  startedAt: "2026-12-28T01:00:00.000Z",
  otherCount: 2, latestOtherAt: "2026-12-28T00:00:00.000Z", revokedCount: 0,
};
const after: MyLoginsPage = {
  ...before, revision: "c".repeat(64), otherCount: 0, latestOtherAt: null, revokedCount: 2,
};
const empty = { ...after, revokedCount: 0 };
const failure = (status: number, code: string) => ({ ok: false, error: { status, code } });
const unavailable = failure(503, "unavailable");

test("sends only scoped GET or an explicit bodyless POST with the confirmed revision", async t => {
  let payload = before;
  const fetch = t.mock.method(globalThis, "fetch", async (_path: string, _options: RequestInit) =>
    Response.json(payload));
  assert.deepEqual(await myLogins(null, request), { ok: true, data: before });
  payload = after;
  assert.deepEqual(await myLogins(before, request), { ok: true, data: after });

  for (const [index, method] of ["GET", "POST"].entries()) {
    const [path, options] = fetch.mock.calls[index].arguments;
    assert.equal(path, "/api/management/my-logins");
    assert.equal(options.method, method);
    assert.equal(options.credentials, "same-origin");
    assert.equal(options.mode, "same-origin");
    assert.equal(options.cache, "no-store");
    assert.equal(options.redirect, "error");
    assert.equal(options.signal, request.signal);
    assert.equal(options.body, undefined);
    const headers = new Headers(options.headers);
    assert.deepEqual(Object.fromEntries(headers), {
      accept: "application/json",
      "x-rete-scope-revision": request.scopeRevision,
      "x-rete-session-revision": request.sessionRevision,
      ...(method === "POST" ? { "x-rete-logins-revision": before.revision } : {}),
    });
  }
  assert.equal(fetch.mock.callCount(), 2);
});

test("validates exact summary fields and revoke continuity", async t => {
  let payload: unknown = empty;
  t.mock.method(globalThis, "fetch", async () => Response.json(payload));
  assert.deepEqual(await myLogins(null, request), { ok: true, data: empty });
  for (payload of [
    null, { ...before, extra: true }, { ...before, startedAt: "2026-02-30T00:00:00.000Z" },
    { ...before, latestOtherAt: "2026-12-28T00:00:00Z" }, { ...before, latestOtherAt: null },
    { ...before, otherCount: 0 }, { ...before, otherCount: 4096 }, { ...before, otherCount: 0.5 },
    { ...before, revision: before.revision.toUpperCase() }, { ...before, revision: before.revision + "\n" },
    { ...before, revokedCount: 1 },
  ]) {
    assert.deepEqual(await myLogins(null, request), unavailable);
  }
  for (payload of [
    { ...after, startedAt: before.latestOtherAt }, { ...after, revision: before.revision },
    { ...after, revokedCount: 1 }, { ...after, otherCount: 1, latestOtherAt: before.latestOtherAt },
  ]) {
    assert.deepEqual(await myLogins(before, request), unavailable);
  }
  payload = { ...before, scopeRevision: "different-scope" };
  assert.deepEqual(await myLogins(null, request), failure(403, "forbidden"));
});

test("rejects invalid request inputs before fetch", async t => {
  const fetch = t.mock.method(globalThis, "fetch", async () => Response.json(before));
  assert.deepEqual(await myLogins(before, { ...request, sessionRevision: "" }), failure(400, "invalid-query"));
  assert.deepEqual(await myLogins({ ...before, scopeRevision: "different-scope" }, request), failure(403, "forbidden"));
  assert.deepEqual(await myLogins(after, request), failure(400, "invalid-query"));
  assert.deepEqual(await myLogins(empty, request), failure(409, "stale-logins"));
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(myLogins(null, { ...request, signal: controller.signal }), { name: "AbortError" });
  assert.equal(fetch.mock.callCount(), 0);
});

test("preserves access failures, signals stale confirmation, and never retries POST", async t => {
  let status = 409;
  let code = "stale-logins";
  const fetch = t.mock.method(globalThis, "fetch", async () => Response.json({ code }, { status }));
  assert.deepEqual(await myLogins(before, request), failure(409, "stale-logins"));
  code = "unknown";
  assert.deepEqual(await myLogins(before, request), unavailable);
  status = 401;
  assert.deepEqual(await myLogins(before, request), failure(401, "unauthenticated"));
  status = 403;
  code = "no-membership";
  assert.deepEqual(await myLogins(before, request), failure(403, "no-membership"));
  status = 503;
  assert.deepEqual(await myLogins(before, request), unavailable);
  fetch.mock.mockImplementation(async () => { throw new TypeError("fixture lost response"); });
  assert.deepEqual(await myLogins(before, request), unavailable);
  assert.equal(fetch.mock.callCount(), 6);
});

test("drops a successful or stale response after abort while preserving authorization status", async t => {
  let controller = new AbortController();
  let response = Response.json(after);
  t.mock.method(globalThis, "fetch", async () => {
    controller.abort();
    return response;
  });
  await assert.rejects(myLogins(before, { ...request, signal: controller.signal }), { name: "AbortError" });
  controller = new AbortController();
  response = Response.json({ code: "stale-logins" }, { status: 409 });
  await assert.rejects(myLogins(before, { ...request, signal: controller.signal }), { name: "AbortError" });
  controller = new AbortController();
  response = Response.json({}, { status: 401 });
  assert.deepEqual(await myLogins(before, { ...request, signal: controller.signal }), failure(401, "unauthenticated"));
});
