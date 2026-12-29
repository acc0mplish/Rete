import assert from "node:assert/strict";
import { test } from "node:test";
import { inventory } from "./inventory.ts";

assert.ok(inventory.issueEnrollmentCode);
const issue = inventory.issueEnrollmentCode;
const id = "asset-1";
const request = { scopeRevision: "scope-1", sessionRevision: "0123456789abcdef".repeat(2) };
const now = Date.parse("2026-12-27T00:00:00.000Z");
const iso = (time: number) => new Date(time).toISOString();
const command = { revision: "a".repeat(64), verifiedAt: iso(now - 10) };
const grant = {
  ...command, id, organizationId: "합성 조직", siteId: "시험 사업장",
  issuedAt: iso(now), expiresAt: iso(now + 600_000), code: "b".repeat(32),
};
const failure = (status: number, code: string) => ({ ok: false, error: { status, code } });
const invalid = failure(400, "invalid-enrollment-code");
const stale = failure(409, "stale-enrollment-code");
const unavailable = failure(503, "unavailable");

test("issues exactly one scoped POST with the two request fields", async t => {
  t.mock.method(Date, "now", () => now);
  const fetch = t.mock.method(globalThis, "fetch", async (_url: string, _options: RequestInit) => Response.json(grant));
  const signal = new AbortController().signal;
  const result = await issue(id, command, { ...request, signal });
  assert.ok(result.ok && result.data.code === grant.code);
  assert.equal(fetch.mock.callCount(), 1);
  const [url, options] = fetch.mock.calls[0]!.arguments;
  assert.equal(url, "/api/management/enrollment-codes/asset-1");
  assert.equal(options.method, "POST");
  assert.equal(options.signal, signal);
  assert.equal(options.credentials, "same-origin");
  assert.equal(options.mode, "same-origin");
  assert.equal(options.cache, "no-store");
  assert.equal(options.redirect, "error");
  assert.equal(options.referrerPolicy, "strict-origin");
  const headers = new Headers(options.headers);
  assert.equal(headers.get("Accept"), "application/json");
  assert.equal(headers.get("X-Rete-Scope-Revision"), request.scopeRevision);
  assert.equal(headers.get("X-Rete-Session-Revision"), request.sessionRevision);
  assert.equal(headers.get("Content-Type"), "application/json");
  assert.deepEqual(JSON.parse(options.body as string), command);
});

test("rejects missing and invalid session revisions before POST", async t => {
  t.mock.method(Date, "now", () => now);
  const fetch = t.mock.method(globalThis, "fetch", async () => Response.json(grant));
  const unauthenticated = failure(401, "unauthenticated");
  assert.deepEqual(await issue(id, command, { scopeRevision: request.scopeRevision }), unauthenticated);
  for (const sessionRevision of [undefined, "", "a".repeat(31), "A".repeat(32), request.sessionRevision + "\n"]) {
    assert.deepEqual(await issue(id, command, { ...request, sessionRevision }), unauthenticated);
  }
  assert.equal(fetch.mock.callCount(), 0);
});

test("rejects malformed, out-of-scope and stale requests before POST", async t => {
  t.mock.method(Date, "now", () => now);
  const fetch = t.mock.method(globalThis, "fetch", async () => Response.json(grant));
  for (const body of [
    null, { ...command, extra: true }, { ...command, revision: "A".repeat(64) },
    { ...command, verifiedAt: "2026-02-30T00:00:00.000Z" },
  ]) {
    assert.deepEqual(await issue(id, body as typeof command, request), invalid);
  }
  for (const verifiedAt of [iso(now + 1), iso(now - 600_000)]) {
    assert.deepEqual(await issue(id, { ...command, verifiedAt }, request), stale);
  }
  assert.deepEqual(await issue("../asset-1", command, request), failure(404, "not-found"));
  assert.deepEqual(await issue(id, command, { ...request, scopeRevision: "" }), failure(403, "forbidden"));
  assert.equal(fetch.mock.callCount(), 0);
});

test("exposes only exact matching unexpired grants", async t => {
  let currentTime = now;
  let reply: unknown;
  t.mock.method(Date, "now", () => currentTime);
  t.mock.method(globalThis, "fetch", async () => {
    currentTime = reply === grant ? now + 600_000 : now;
    return Response.json(reply);
  });
  for (reply of [
    null, { ...grant, extra: true }, { ...grant, id: "other" }, { ...grant, revision: "c".repeat(64) },
    { ...grant, verifiedAt: iso(now - 1) }, { ...grant, code: "B".repeat(32) },
    { ...grant, organizationId: " " }, { ...grant, siteId: null },
    { ...grant, issuedAt: iso(now - 11), expiresAt: iso(now + 599_989) },
    { ...grant, issuedAt: iso(now + 1), expiresAt: iso(now + 600_001) },
    { ...grant, expiresAt: iso(now + 599_999) }, grant,
  ]) {
    const result = await issue(id, command, request);
    assert.equal(result.ok, false);
    assert.deepEqual(result, unavailable);
  }
});

test("preserves fixed errors and authorization without replaying lost requests", async t => {
  t.mock.method(Date, "now", () => now);
  let respond: () => Response;
  const fetch = t.mock.method(globalThis, "fetch", async () => respond());
  for (const [status, code] of [
    [400, "invalid-enrollment-code"], [409, "stale-enrollment-code"], [409, "stale-session"],
  ] as const) {
    respond = () => Response.json({ code }, { status });
    assert.deepEqual(await issue(id, command, request), failure(status, code));
    respond = () => Response.json({ code, extra: true }, { status });
    assert.deepEqual(await issue(id, command, request), unavailable);
  }
  respond = () => Response.json({ code: "stale-session" }, { status: 400 });
  assert.deepEqual(await issue(id, command, request), unavailable);
  for (const [status, code] of [[401, "unauthenticated"], [403, "forbidden"], [404, "not-found"]] as const) {
    respond = () => new Response(new ReadableStream(), { status });
    assert.deepEqual(await issue(id, command, request), failure(status, code));
  }
  respond = () => Response.json(grant, { status: 202 });
  assert.deepEqual(await issue(id, command, request), unavailable);
  const controller = new AbortController();
  respond = () => {
    controller.abort();
    return Response.json(grant);
  };
  await assert.rejects(issue(id, command, { ...request, signal: controller.signal }), { name: "AbortError" });
  const calls = fetch.mock.callCount();
  await assert.rejects(issue(id, command, { ...request, signal: controller.signal }), { name: "AbortError" });
  assert.equal(fetch.mock.callCount(), calls);
  respond = () => { throw new TypeError("response lost"); };
  assert.deepEqual(await issue(id, command, request), unavailable);
  assert.equal(fetch.mock.callCount(), calls + 1);
});
