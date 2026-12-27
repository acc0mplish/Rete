import assert from "node:assert/strict";
import { test } from "node:test";
import type { EnrollmentCodeStatus } from "../src/components/management/contracts.ts";
import { inventory } from "./inventory.ts";

assert.ok(inventory.enrollmentCodeStatus);
const read = inventory.enrollmentCodeStatus;
const id = "asset-1";
const request = { scopeRevision: "scope-1" };
const issued = Date.parse("2026-12-27T00:00:00.000Z");
const iso = (time: number) => new Date(time).toISOString();
const pending: EnrollmentCodeStatus = {
  ...request, id, organizationId: "합성 조직", siteId: "시험 사업장", revision: "a".repeat(64),
  verifiedAt: iso(issued - 1), asOf: iso(issued), state: "pending",
  issuedAt: iso(issued), expiresAt: iso(issued + 600_000), consumedAt: null,
};
const failure = (status: number, code: string) => ({ ok: false, error: { status, code } });

test("reads each state through one scoped GET and evaluates age using asOf", async t => {
  const elapsedAt = pending.expiresAt!;
  let reply: EnrollmentCodeStatus = pending;
  const fetch = t.mock.method(globalThis, "fetch", async (_url: string, _options: RequestInit) => Response.json(reply));
  const signal = new AbortController().signal;
  const statuses: EnrollmentCodeStatus[] = [
    pending,
    { ...pending, state: "none", issuedAt: null, expiresAt: null },
    { ...pending, state: "inactive", asOf: iso(issued + 599_999) },
    { ...pending, state: "elapsed", asOf: elapsedAt },
    { ...pending, state: "consumed", consumedAt: pending.issuedAt },
    { ...pending, state: "consumed", asOf: elapsedAt, consumedAt: iso(issued + 599_999) },
  ];
  for (reply of statuses) {
    assert.deepEqual(await read(id, { ...request, signal }), { ok: true, data: reply });
  }
  assert.equal(fetch.mock.callCount(), 6);
  for (const call of fetch.mock.calls) {
    const [url, options] = call.arguments;
    assert.equal(url, "/api/management/enrollment-code-status/asset-1");
    assert.equal(options.method ?? "GET", "GET");
    assert.equal(options.body, undefined);
    assert.equal(options.signal, signal);
    assert.equal(options.credentials, "same-origin");
    assert.equal(options.mode, "same-origin");
    assert.equal(options.cache, "no-store");
    assert.equal(options.redirect, "error");
    const headers = new Headers(options.headers);
    assert.equal(headers.get("Accept"), "application/json");
    assert.equal(headers.get("X-Rete-Scope-Revision"), request.scopeRevision);
  }
});

test("rejects malformed status payloads and stale scope revisions", async t => {
  let reply: unknown;
  t.mock.method(globalThis, "fetch", async () => Response.json(reply));
  for (reply of [
    null, [], { ...pending, code: "unexpected" }, { ...pending, consumedAt: undefined },
    { ...pending, id: "other" }, { ...pending, revision: "A".repeat(64) },
    { ...pending, organizationId: " " }, { ...pending, siteId: null },
    { ...pending, state: "unknown" }, { ...pending, state: "none" },
    { ...pending, state: "consumed" }, { ...pending, consumedAt: pending.issuedAt },
    { ...pending, verifiedAt: "2026-02-30T00:00:00.000Z" },
    { ...pending, asOf: "2026-12-27T00:00:00Z" },
    { ...pending, asOf: iso(issued - 1) },
    { ...pending, verifiedAt: iso(issued + 1) },
    { ...pending, verifiedAt: iso(issued - 600_000) },
    { ...pending, expiresAt: iso(issued + 599_999) },
    { ...pending, asOf: pending.expiresAt },
    { ...pending, state: "inactive", asOf: pending.expiresAt },
    { ...pending, state: "elapsed", asOf: iso(issued + 599_999) },
    { ...pending, state: "consumed", consumedAt: iso(issued - 1) },
    { ...pending, state: "consumed", consumedAt: iso(issued + 1) },
    { ...pending, state: "consumed", asOf: pending.expiresAt, consumedAt: pending.expiresAt },
  ]) {
    assert.deepEqual(await read(id, request), failure(503, "unavailable"), JSON.stringify(reply));
  }
  reply = { ...pending, scopeRevision: "scope-2" };
  assert.deepEqual(await read(id, request), failure(403, "forbidden"));
});

test("forwards authorization failures even when the status GET is canceled concurrently", async t => {
  let status = 401;
  t.mock.method(globalThis, "fetch", async () => new Response(null, { status }));
  for (const [httpStatus, code] of [[401, "unauthenticated"], [403, "forbidden"]] as const) {
    status = httpStatus;
    const controller = new AbortController();
    const result = read(id, { ...request, signal: controller.signal });
    controller.abort();
    assert.deepEqual(await result, failure(status, code));
  }
});

test("preserves read errors and discards canceled requests", async t => {
  let respond = () => Response.json(pending);
  const fetch = t.mock.method(globalThis, "fetch", async () => respond());
  assert.deepEqual(await read("../asset-1", request), failure(404, "not-found"));
  assert.deepEqual(await read(id, { scopeRevision: " " }), failure(403, "forbidden"));
  const canceled = new AbortController();
  canceled.abort();
  await assert.rejects(read(id, { ...request, signal: canceled.signal }), { name: "AbortError" });
  assert.equal(fetch.mock.callCount(), 0);

  for (const [status, code] of [[401, "unauthenticated"], [403, "forbidden"], [404, "not-found"]] as const) {
    respond = () => new Response(null, { status });
    assert.deepEqual(await read(id, request), failure(status, code));
  }
  respond = () => new Response("{");
  assert.deepEqual(await read(id, request), failure(503, "unavailable"));
  const inFlight = new AbortController();
  respond = () => {
    inFlight.abort();
    return Response.json(pending);
  };
  await assert.rejects(read(id, { ...request, signal: inFlight.signal }), { name: "AbortError" });
});
