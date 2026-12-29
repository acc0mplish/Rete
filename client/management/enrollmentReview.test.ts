import assert from "node:assert/strict";
import { test } from "node:test";
import { inventory } from "./inventory.ts";

const review = inventory.enrollmentReview!;
const readRequest = { scopeRevision: "scope", signal: new AbortController().signal };
const request = { ...readRequest, sessionRevision: "a".repeat(32) };
const pending = {
  id: "asset-1", organizationId: " 한국 조직 ", siteId: "서울 사업장",
  spkiSha256: "a".repeat(64), revision: "b".repeat(64),
  state: "pending", actor: null, changedAt: null,
};
const approved = {
  ...pending, revision: "c".repeat(64), state: "approved",
  actor: "admin_1", changedAt: "2026-12-27T00:00:00.001Z",
};
const revoked = { ...approved, revision: "d".repeat(64), state: "revoked" };
const approve = { action: "approve", revision: pending.revision, spkiSha256: pending.spkiSha256 } as const;
const revoke = { ...approve, action: "revoke", revision: approved.revision } as const;
const unavailable = { ok: false, error: { status: 503, code: "unavailable" } };
const invalid = { ok: false, error: { status: 400, code: "invalid-enrollment-review" } };
const notFound = { ok: false, error: { status: 404, code: "not-found" } };

test("enrollment review sends scoped GET, approval and revocation", async t => {
  let data: unknown;
  const fetch = t.mock.method(globalThis, "fetch", async (_url: string, _options: RequestInit) => Response.json(data));
  for (const [command, expected] of [[null, pending], [approve, approved], [revoke, revoked]] as const) {
    data = expected;
    assert.deepEqual(await review(pending.id, command, request), { ok: true, data });
    const [url, options] = fetch.mock.calls.at(-1)!.arguments;
    assert.equal(url, "/api/management/enrollment-reviews/asset-1");
    assert.equal(options.signal, request.signal);
    assert.equal(options.credentials, "same-origin");
    assert.equal(options.mode, "same-origin");
    assert.equal(options.redirect, "error");
    assert.equal(options.cache, "no-store");
    const headers = new Headers(options.headers);
    assert.equal(headers.get("Accept"), "application/json");
    assert.equal(headers.get("X-Rete-Scope-Revision"), request.scopeRevision);
    assert.equal(options.method, command ? "POST" : "GET");
    assert.equal(headers.get("Content-Type"), command ? "application/json" : null);
    assert.equal(headers.get("X-Rete-Session-Revision"), command ? request.sessionRevision : null);
    if (command) {
      assert.equal(options.referrerPolicy, "strict-origin");
      assert.deepEqual(JSON.parse(options.body as string), command);
    } else {
      assert.equal(options.body, undefined);
    }
  }
  assert.equal(fetch.mock.callCount(), 3);
});

test("enrollment review rejects invalid IDs and commands before fetch", async t => {
  const fetch = t.mock.method(globalThis, "fetch", async () => Response.json(pending));
  for (const id of ["", "../asset-1", "asset-1\n", "a".repeat(65), null]) {
    assert.deepEqual(await review(id as string, null, request), notFound);
  }
  for (const command of [
    undefined, [], { ...approve, extra: true }, { ...approve, action: "start" },
    { ...approve, revision: "old" }, { ...approve, spkiSha256: approve.spkiSha256.toUpperCase() },
    { ...approve, spkiSha256: approve.spkiSha256 + "\n" },
  ]) {
    assert.deepEqual(await review(pending.id, command as typeof approve, request), invalid);
  }
  const unauthenticated = { ok: false, error: { status: 401, code: "unauthenticated" } };
  assert.deepEqual(await review(pending.id, approve, readRequest), unauthenticated);
  for (const sessionRevision of [undefined, "", "A".repeat(32), "a".repeat(31), request.sessionRevision + "\n"]) {
    assert.deepEqual(await review(pending.id, approve, { ...request, sessionRevision }), unauthenticated);
  }
  assert.equal(fetch.mock.callCount(), 0);
});

test("enrollment review validates exact DTO and matches mutation responses", async t => {
  let data: unknown;
  t.mock.method(globalThis, "fetch", async () => Response.json(data));
  for (data of [pending, approved, revoked]) {
    assert.deepEqual(await review(pending.id, null, readRequest), { ok: true, data });
  }
  for (data of [
    null, [], { ...pending, extra: true }, { ...pending, changedAt: undefined },
    { ...pending, id: "asset-2" }, { ...pending, organizationId: " \t" }, { ...pending, siteId: null },
    { ...pending, spkiSha256: pending.spkiSha256.toUpperCase() }, { ...pending, revision: 3 },
    { ...pending, state: "unknown" }, { ...pending, actor: approved.actor },
    { ...pending, changedAt: approved.changedAt }, { ...approved, actor: null },
    { ...approved, actor: "invalid actor" }, { ...revoked, changedAt: null },
    ...["2026-02-30T00:00:00.001Z", "2026-12-27T00:00:00Z", "2026-12-27T00:00:00.001+00:00"]
      .map(changedAt => ({ ...approved, changedAt })),
  ]) {
    assert.deepEqual(await review(pending.id, null, request), unavailable);
  }
  for (data of [
    pending, revoked, { ...approved, spkiSha256: "f".repeat(64) }, { ...approved, revision: approve.revision },
  ]) {
    assert.deepEqual(await review(pending.id, approve, request), unavailable);
  }
  data = approved;
  assert.deepEqual(await review(pending.id, revoke, request), unavailable);
});

test("enrollment review preserves endpoint errors and never resends a lost mutation", async t => {
  let respond: () => Response;
  let controller = new AbortController();
  const fetch = t.mock.method(globalThis, "fetch", async () => respond());
  const run = () => review(pending.id, approve, { ...request, signal: controller.signal });
  respond = () => Response.json({ code: "invalid-enrollment-review" }, { status: 400 });
  assert.deepEqual(await run(), invalid);
  respond = () => Response.json({ code: "stale-enrollment-review" }, { status: 409 });
  assert.deepEqual(await run(), { ok: false, error: { status: 409, code: "stale-enrollment-review" } });
  respond = () => Response.json({ code: "stale-session" }, { status: 409 });
  assert.deepEqual(await run(), { ok: false, error: { status: 409, code: "stale-session" } });
  respond = () => Response.json({ code: "stale-session" }, { status: 400 });
  assert.deepEqual(await run(), unavailable);
  respond = () => Response.json({ code: "stale-session", extra: true }, { status: 409 });
  assert.deepEqual(await run(), unavailable);
  for (const status of [400, 409, 500]) {
    for (const body of ["{", '{"code":"unexpected"}']) {
      respond = () => new Response(body, { status });
      assert.deepEqual(await run(), unavailable);
    }
  }
  respond = () => new Response(null, { status: 404 });
  assert.deepEqual(await run(), notFound);
  for (const [status, code] of [[401, "unauthenticated"], [403, "forbidden"]] as const) {
    controller = new AbortController();
    respond = () => {
      controller.abort();
      return new Response(new ReadableStream(), { status });
    };
    assert.deepEqual(await run(), { ok: false, error: { status, code } });
  }
  const calls = fetch.mock.callCount();
  await assert.rejects(run(), { name: "AbortError" });
  assert.equal(fetch.mock.callCount(), calls);
  controller = new AbortController();
  respond = () => { throw new TypeError("response lost"); };
  assert.deepEqual(await run(), unavailable);
  assert.equal(fetch.mock.callCount(), calls + 1);
});
