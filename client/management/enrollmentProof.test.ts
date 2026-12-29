import assert from "node:assert/strict";
import { test } from "node:test";
import { inventory } from "./inventory.ts";

const proof = inventory.enrollmentProof!;
const readRequest = { scopeRevision: "scope", signal: new AbortController().signal };
const request = { ...readRequest, sessionRevision: "a".repeat(32) };
const none = {
  id: "asset-1", organizationId: " 한국 조직 ", siteId: "서울 사업장",
  revision: "a".repeat(64), state: "none", nonce: null, expiresAt: null, verifiedAt: null,
};
const timestamp = "2026-12-27T00:00:00.001Z";
const pending = { ...none, state: "pending", nonce: "b".repeat(64), expiresAt: timestamp };
const verified = { ...none, state: "verified", verifiedAt: timestamp };
const challenge = { action: "challenge", revision: none.revision } as const;
const verify = {
  ...challenge, action: "verify", nonce: pending.nonce,
  publicKey: "A".repeat(59), signature: "A".repeat(86),
} as const;
const unavailable = { ok: false, error: { status: 503, code: "unavailable" } };
const invalid = { ok: false, error: { status: 400, code: "invalid-enrollment-proof" } };
const stale = { ok: false, error: { status: 409, code: "stale-enrollment-proof" } };
const notFound = { ok: false, error: { status: 404, code: "not-found" } };

test("enrollment proof sends scoped GET and exact POST commands", async t => {
  let data: unknown;
  const fetch = t.mock.method(globalThis, "fetch", async (_url: string, _options: RequestInit) => Response.json(data));
  for (const [command, expected] of [[null, none], [challenge, pending], [verify, verified]] as const) {
    data = expected;
    assert.deepEqual(await proof(none.id, command, request), { ok: true, data });
    const [url, options] = fetch.mock.calls.at(-1)!.arguments;
    assert.equal(url, "/api/management/enrollment-proofs/asset-1");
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

test("enrollment proof rejects malformed requests before fetch", async t => {
  const fetch = t.mock.method(globalThis, "fetch", async () => Response.json(none));
  for (const id of ["", "../asset-1", "asset-1?x=1", "asset-1\n", "a".repeat(65), null]) {
    assert.deepEqual(await proof(id as string, null, request), notFound);
  }
  for (const command of [
    undefined, [], { ...challenge, action: "start" }, { ...challenge, revision: "old" },
    { ...challenge, nonce: verify.nonce }, { ...verify, privateKey: "unused" },
    { ...verify, message: "unused" }, { ...verify, url: "/unused" },
    { ...verify, nonce: "B".repeat(64) }, { ...verify, nonce: verify.nonce + "\n" },
    { ...verify, publicKey: "A".repeat(58) + "B" },
    { ...verify, publicKey: "A".repeat(58) + "/" },
    { ...verify, publicKey: verify.publicKey + "=" },
    { ...verify, signature: "A".repeat(85) + "B" },
    { ...verify, signature: verify.signature.slice(1) },
  ]) {
    assert.deepEqual(await proof(none.id, command as typeof verify, request), invalid);
  }
  const unauthenticated = { ok: false, error: { status: 401, code: "unauthenticated" } };
  assert.deepEqual(await proof(none.id, verify, readRequest), unauthenticated);
  for (const sessionRevision of [undefined, "", "A".repeat(32), "a".repeat(31), request.sessionRevision + "\n"]) {
    assert.deepEqual(await proof(none.id, verify, { ...request, sessionRevision }), unauthenticated);
  }
  assert.equal(fetch.mock.callCount(), 0);
});

test("enrollment proof checks exact DTO, state fields, timestamps and mutation agreement", async t => {
  let data: unknown;
  t.mock.method(globalThis, "fetch", async () => Response.json(data));
  for (data of [none, pending, verified]) {
    assert.deepEqual(await proof(none.id, null, readRequest), { ok: true, data });
  }
  for (data of [
    null, [], { ...none, publicKey: verify.publicKey }, { ...none, verifiedAt: undefined },
    { ...none, id: "other" }, { ...none, organizationId: " \t" }, { ...none, siteId: null },
    { ...none, revision: 3 }, { ...none, state: "unknown" }, { ...none, expiresAt: timestamp },
    { ...pending, nonce: null }, { ...pending, verifiedAt: timestamp }, { ...pending, expiresAt: null },
    { ...verified, nonce: pending.nonce }, { ...verified, expiresAt: timestamp },
    ...["2026-02-30T00:00:00.001Z", "2026-12-27T00:00:00Z", "2026-12-27T00:00:00.001+00:00"]
      .map(verifiedAt => ({ ...verified, verifiedAt })),
  ]) {
    assert.deepEqual(await proof(none.id, null, request), unavailable);
  }
  for (const [command, reply] of [
    [challenge, none], [challenge, verified], [verify, pending],
    [challenge, { ...pending, revision: "c".repeat(64) }],
    [verify, { ...verified, revision: "c".repeat(64) }],
  ] as const) {
    data = reply;
    assert.deepEqual(await proof(none.id, command, request), unavailable);
  }
});

test("enrollment proof prioritizes authorization and never resends a lost mutation", async t => {
  let respond: () => Response;
  let controller = new AbortController();
  const fetch = t.mock.method(globalThis, "fetch", async () => respond());
  const run = () => proof(none.id, verify, { ...request, signal: controller.signal });
  respond = () => Response.json({ code: "invalid-enrollment-proof" }, { status: 400 });
  assert.deepEqual(await run(), invalid);
  respond = () => Response.json({ code: "stale-enrollment-proof" }, { status: 409 });
  assert.deepEqual(await run(), stale);
  respond = () => Response.json({ code: "stale-session" }, { status: 409 });
  assert.deepEqual(await run(), { ok: false, error: { status: 409, code: "stale-session" } });
  respond = () => Response.json({ code: "stale-session" }, { status: 400 });
  assert.deepEqual(await run(), unavailable);
  respond = () => Response.json({ code: "stale-session", extra: true }, { status: 409 });
  assert.deepEqual(await run(), unavailable);
  for (const status of [400, 409, 500]) {
    for (const body of ["{", '{"code":"unexpected"}', '{"code":"stale-enrollment-proof","nonce":"extra"}']) {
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
