import assert from "node:assert/strict";
import { test } from "node:test";
import { inventory, readConsoleSession } from "./inventory.ts";

const request = { scopeRevision: "scope", signal: new AbortController().signal };
const empty = {
  scopeRevision: request.scopeRevision,
  id: "planned-1",
  siteId: "서울 사업장",
  revision: "a".repeat(64),
  reason: null,
  retry: null,
  ownerId: null,
  changedAt: null,
};
const active = {
  ...empty,
  revision: "b".repeat(64),
  reason: "network",
  retry: "ready",
  ownerId: "admin_1",
  changedAt: "2026-12-28T00:00:00.001Z",
} as const;
const cleared = { ...empty, revision: "c".repeat(64) };
const save = { revision: empty.revision, reason: active.reason, retry: active.retry } as const;
const clear = { revision: active.revision, reason: null, retry: null } as const;
const unavailable = { ok: false, error: { status: 503, code: "unavailable" } };
const invalid = { ok: false, error: { status: 400, code: "invalid-enrollment-exception" } };
const notFound = { ok: false, error: { status: 404, code: "not-found" } };
const forbidden = { ok: false, error: { status: 403, code: "forbidden" } };

test("enrollment exception sends scoped GET, save and clear", async t => {
  let data: unknown;
  const fetch = t.mock.method(globalThis, "fetch", async (_url: string, _options: RequestInit) => Response.json(data));

  for (const [command, expected] of [[null, empty], [save, active], [clear, cleared]] as const) {
    data = expected;
    assert.deepEqual(await inventory.enrollmentException!(empty.id, command, request), { ok: true, data });
    const [url, options] = fetch.mock.calls.at(-1)!.arguments;
    assert.equal(url, "/api/management/enrollment-exceptions/planned-1");
    assert.ok(options);
    assert.equal(options.signal, request.signal);
    assert.equal(options.credentials, "same-origin");
    assert.equal(options.mode, "same-origin");
    assert.equal(options.redirect, "error");
    assert.equal(options.cache, "no-store");
    const headers = new Headers(options.headers);
    assert.equal(headers.get("Accept"), "application/json");
    assert.equal(headers.get("X-Rete-Scope-Revision"), request.scopeRevision);
    assert.equal(options.method, command === null ? "GET" : "POST");
    assert.equal(headers.get("Content-Type"), command === null ? null : "application/json");
    if (command === null) {
      assert.equal(options.body, undefined);
    } else {
      assert.equal(options.referrerPolicy, "strict-origin");
      assert.deepEqual(JSON.parse(String(options.body)), command);
    }
  }
  assert.equal(fetch.mock.callCount(), 3);
});

test("enrollment exception rejects invalid IDs and commands before fetch", async t => {
  const fetch = t.mock.method(globalThis, "fetch", async () => Response.json(empty));
  const run = inventory.enrollmentException!;
  for (const id of ["", "../planned-1", "planned-1\n", "a".repeat(65)]) {
    assert.deepEqual(await run(id, null, request), notFound, id);
  }
  for (const command of [
    undefined, [], { ...save, reason: "unknown" }, { ...save, retry: "unknown" },
    { ...save, reason: null }, { ...save, retry: null }, { ...clear, retry: undefined },
    { ...save, revision: save.revision.toUpperCase() }, { ...save, revision: save.revision + "\n" },
    { ...save, note: "synthetic note" }, { ...save, ownerId: active.ownerId },
  ]) {
    assert.deepEqual(await run(empty.id, command as typeof save, request), invalid, JSON.stringify(command));
  }
  assert.equal(fetch.mock.callCount(), 0);
});

test("enrollment exception validates exact response shape and request binding", async t => {
  let data: unknown;
  t.mock.method(globalThis, "fetch", async () => Response.json(data));
  const run = inventory.enrollmentException!;
  data = active;
  assert.deepEqual(await run(empty.id, null, request), { ok: true, data });
  data = { ...active, scopeRevision: "other-scope" };
  assert.deepEqual(await run(empty.id, null, request), forbidden);
  for (data of [
    null, [], { ...empty, extra: true }, { ...empty, ownerId: undefined },
    { ...active, id: "planned-2" }, { ...active, siteId: "" },
    { ...active, revision: active.revision.toUpperCase() }, { ...active, revision: active.revision + "\n" },
    { ...empty, reason: "identity" }, { ...empty, retry: "blocked" },
    { ...empty, ownerId: active.ownerId }, { ...empty, changedAt: active.changedAt },
    { ...active, reason: "invalid" }, { ...active, retry: "invalid" }, { ...active, retry: null },
    { ...active, ownerId: null }, { ...active, ownerId: "invalid owner" }, { ...active, changedAt: null },
    ...["2026-02-30T00:00:00.001Z", "2026-12-28T00:00:00Z", "2026-12-28T00:00:00.001+00:00"]
      .map(changedAt => ({ ...active, changedAt })),
  ]) {
    assert.deepEqual(await run(empty.id, null, request), unavailable, JSON.stringify(data));
  }
  for (data of [
    cleared, { ...active, revision: save.revision }, { ...active, reason: "identity" },
    { ...active, retry: "scheduled" },
  ]) {
    assert.deepEqual(await run(empty.id, save, request), unavailable, JSON.stringify(data));
  }
  for (data of [{ ...active, revision: cleared.revision }, { ...cleared, revision: clear.revision }]) {
    assert.deepEqual(await run(empty.id, clear, request), unavailable, JSON.stringify(data));
  }
});

test("enrollment exception preserves endpoint errors and does not retry a lost save", async t => {
  let respond: () => Response;
  const fetch = t.mock.method(globalThis, "fetch", async () => respond());
  const run = () => inventory.enrollmentException!(empty.id, save, request);

  for (const [status, code, expected] of [
    [400, "invalid-enrollment-exception", invalid],
    [401, "unauthenticated", { ok: false, error: { status: 401, code: "unauthenticated" } }],
    [403, "forbidden", forbidden],
    [403, "no-membership", { ok: false, error: { status: 403, code: "no-membership" } }],
    [404, "not-found", notFound],
    [409, "stale-enrollment-exception", { ok: false, error: { status: 409, code: "stale-enrollment-exception" } }],
    [503, "unavailable", unavailable],
  ] as const) {
    respond = () => Response.json({ code }, { status });
    assert.deepEqual(await run(), expected);
  }
  for (const status of [200, 400, 409]) {
    respond = () => new Response("{", { status });
    assert.deepEqual(await run(), unavailable);
  }
  for (const status of [400, 409]) {
    respond = () => Response.json({ code: "unexpected" }, { status });
    assert.deepEqual(await run(), unavailable);
  }
  respond = () => Response.json(active, { status: 201 });
  assert.deepEqual(await run(), unavailable);
  const calls = fetch.mock.callCount();
  respond = () => { throw new TypeError("synthetic response loss"); };
  assert.deepEqual(await run(), unavailable);
  assert.equal(fetch.mock.callCount(), calls + 1);
});

test("enrollment exception preserves 401 and 403 when cancellation interrupts the error body", async t => {
  let respond: () => Response;
  t.mock.method(globalThis, "fetch", async () => respond());
  for (const [status, code] of [[401, "unauthenticated"], [403, "forbidden"]] as const) {
    const controller = new AbortController();
    respond = () => {
      const response = Response.json({ code }, { status });
      t.mock.method(response, "json", async () => {
        controller.abort();
        throw controller.signal.reason;
      });
      return response;
    };
    const result = await inventory.enrollmentException!(empty.id, save, { ...request, signal: controller.signal });
    assert.equal(controller.signal.aborted, true);
    assert.deepEqual(result, { ok: false, error: { status, code } });
  }
});

test("enrollment exception cancels before dispatch and discards a late success", async t => {
  const controller = new AbortController();
  const fetch = t.mock.method(globalThis, "fetch", async () => {
    const response = Response.json(active);
    const json = response.json.bind(response);
    t.mock.method(response, "json", async () => {
      const data: unknown = await json();
      controller.abort();
      return data;
    });
    return response;
  });
  const run = () => inventory.enrollmentException!(empty.id, save, { ...request, signal: controller.signal });

  await assert.rejects(run(), { name: "AbortError" });
  assert.equal(fetch.mock.callCount(), 1);
  await assert.rejects(run(), { name: "AbortError" });
  assert.equal(fetch.mock.callCount(), 1);
});

test("console session preserves the server's optional enrollment exception support flag", async t => {
  const revision = "d".repeat(32);
  const headers = { "X-Rete-Session-Revision": revision, "X-Rete-Session-Remaining-Ms": "1800000" };
  const admin = { scopeRevision: request.scopeRevision, principal: { id: "admin_1", role: "admin" } };
  let data: unknown;
  const fetch = t.mock.method(globalThis, "fetch", async (_url: string) => Response.json(data, { headers }));
  for (data of [
    { ...admin, enrollmentExceptionSupported: true },
    admin,
    { ...admin, principal: { id: "member_1", role: "member" } },
  ]) {
    const session = await readConsoleSession(request.signal);
    assert.deepEqual(session.result, { ok: true, data });
    assert.equal(session.revision, revision);
    assert.equal(fetch.mock.calls.at(-1)!.arguments[0], "/api/management/me");
  }
  assert.equal(fetch.mock.callCount(), 3);
});
