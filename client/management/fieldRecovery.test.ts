import assert from "node:assert/strict";
import { test } from "node:test";
import { inventory, readConsoleSession } from "./inventory.ts";

const scopeRevision = "synthetic-scope";
const controlRevision = "a".repeat(64);
const deviceId = "synthetic-device";
const actorId = "synthetic-admin";
const request = { scopeRevision, signal: new AbortController().signal };
const none = {
  scopeRevision, id: deviceId, generation: 2, controlRevision,
  revision: "b".repeat(64), state: "none", events: [],
} as const;
const requested = { action: "request", actorId: null, recordedAt: "2026-12-28T00:00:00.001Z" } as const;
const confirmation = { action: "confirm", actorId, recordedAt: "2026-12-28T00:00:00.002Z" } as const;
const pending = { ...none, revision: "c".repeat(64), state: "pending", events: [requested] } as const;
const confirmed = {
  ...pending, revision: "d".repeat(64), state: "confirmed", events: [requested, confirmation],
} as const;
const start = { controlRevision, revision: none.revision, action: "request" } as const;
const finish = { controlRevision, revision: pending.revision, action: "confirm" } as const;
const failure = (status: number, code: string) => ({ ok: false, error: { status, code } });
const unavailable = failure(503, "unavailable");

test("field recovery sends scoped GET, request and confirm with same-origin options", async t => {
  let response: unknown;
  const fetch = t.mock.method(globalThis, "fetch", async (_url: string, _options: RequestInit) =>
    Response.json(response));

  for (const [command, data] of [[null, none], [start, pending], [finish, confirmed], [null, confirmed]] as const) {
    response = data;
    assert.deepEqual(await inventory.fieldRecovery!(deviceId, command, request), { ok: true, data });
    const [url, options] = fetch.mock.calls.at(-1)!.arguments;
    assert.equal(url, "/api/management/field-recoveries/" + deviceId);
    assert.ok(options);
    assert.equal(options.signal, request.signal);
    assert.equal(options.credentials, "same-origin");
    assert.equal(options.mode, "same-origin");
    assert.equal(options.redirect, "error");
    assert.equal(options.cache, "no-store");
    const headers = new Headers(options.headers);
    assert.equal(headers.get("Accept"), "application/json");
    assert.equal(headers.get("X-Rete-Scope-Revision"), scopeRevision);
    assert.equal(options.method, command === null ? "GET" : "POST");
    assert.equal(headers.get("Content-Type"), command === null ? null : "application/json");
    if (command === null) {
      assert.equal(options.body, undefined);
    } else {
      assert.equal(options.referrerPolicy, "strict-origin");
      assert.deepEqual(JSON.parse(String(options.body)), command);
    }
  }
  assert.equal(fetch.mock.callCount(), 4);
});

test("field recovery rejects invalid IDs and commands before fetch", async t => {
  const fetch = t.mock.method(globalThis, "fetch", async () => Response.json(none));
  for (const id of ["", "../synthetic-device", "a".repeat(65)]) {
    assert.deepEqual(await inventory.fieldRecovery!(id, null, request), failure(404, "not-found"));
  }
  for (const command of [
    undefined, [], { ...start, action: "resume" }, { ...start, action: undefined },
    { ...start, actorId }, { ...start, revision: start.revision.toUpperCase() },
    { ...start, controlRevision: controlRevision + "\n" }, { ...start, controlRevision: undefined },
  ]) {
    assert.deepEqual(await inventory.fieldRecovery!(deviceId, command as typeof start, request),
      failure(400, "invalid-field-recovery"), JSON.stringify(command));
  }
  assert.equal(fetch.mock.callCount(), 0);
});

test("field recovery rejects tampered response fields, event history and POST bindings", async t => {
  let response: unknown;
  t.mock.method(globalThis, "fetch", async () => Response.json(response));
  const run = (command: typeof start | typeof finish | null = null) =>
    inventory.fieldRecovery!(deviceId, command, request);

  response = { ...none, scopeRevision: "different-scope" };
  assert.deepEqual(await run(), failure(403, "forbidden"));
  for (response of [
    null, [], { ...none, id: "different-device" }, { ...none, binding: "hidden" },
    { ...none, generation: 0 }, { ...none, generation: 1.5 }, { ...none, generation: "2" },
    { ...none, generation: Number.MAX_SAFE_INTEGER + 1 }, { ...none, controlRevision: "A".repeat(64) },
    { ...none, revision: none.revision + "\n" }, { ...none, events: null },
    { ...none, state: "recovered" }, { ...none, events: [requested] },
    { ...pending, events: [] }, { ...confirmed, events: [requested] },
    { ...confirmed, events: [confirmation, requested] },
    { ...confirmed, events: [requested, requested] },
    { ...confirmed, events: [requested, confirmation, confirmation] },
    { ...pending, events: [{ ...requested, actorHash: "hidden" }] },
    { ...pending, events: [{ ...requested, actorId: undefined }] },
    { ...pending, events: [{ ...requested, actorId: 123 }] },
    ...["2026-02-30T00:00:00.001Z", "2026-12-28T00:00:00Z", "2026-12-28T00:00:00.001+00:00"]
      .map(recordedAt => ({ ...pending, events: [{ ...requested, recordedAt }] })),
  ]) {
    assert.deepEqual(await run(), unavailable, JSON.stringify(response));
  }
  for (response of [none, confirmed, { ...pending, revision: start.revision },
    { ...pending, controlRevision: "e".repeat(64) }]) {
    assert.deepEqual(await run(start), unavailable, JSON.stringify(response));
  }
  for (response of [pending, { ...confirmed, revision: finish.revision },
    { ...confirmed, controlRevision: "e".repeat(64) }]) {
    assert.deepEqual(await run(finish), unavailable, JSON.stringify(response));
  }
});

test("field recovery preserves endpoint errors and never retries a lost POST", async t => {
  let respond: () => Response;
  const fetch = t.mock.method(globalThis, "fetch", async () => respond());
  const run = () => inventory.fieldRecovery!(deviceId, start, request);

  for (const [status, code] of [
    [400, "invalid-field-recovery"], [401, "unauthenticated"], [403, "forbidden"],
    [403, "no-membership"], [404, "not-found"], [409, "stale-field-recovery"], [503, "unavailable"],
  ] as const) {
    respond = () => Response.json({ code }, { status });
    assert.deepEqual(await run(), failure(status, code));
  }
  for (const status of [200, 400, 409]) {
    respond = () => new Response("{", { status });
    assert.deepEqual(await run(), unavailable);
  }
  for (const [status, code] of [[400, "stale-field-recovery"], [409, "invalid-field-recovery"]] as const) {
    respond = () => Response.json({ code }, { status });
    assert.deepEqual(await run(), unavailable);
  }
  respond = () => Response.json(pending, { status: 201 });
  assert.deepEqual(await run(), unavailable);
  const calls = fetch.mock.callCount();
  respond = () => { throw new TypeError("synthetic response loss"); };
  assert.deepEqual(await run(), unavailable);
  assert.equal(fetch.mock.callCount(), calls + 1);
});

test("field recovery preserves observed authorization status when cancellation interrupts JSON", async t => {
  let response: Response;
  t.mock.method(globalThis, "fetch", async () => response);
  for (const [status, code] of [[401, "unauthenticated"], [403, "forbidden"]] as const) {
    const controller = new AbortController();
    response = Response.json({ code }, { status });
    t.mock.method(response, "json", async () => {
      controller.abort();
      throw controller.signal.reason;
    });
    assert.deepEqual(await inventory.fieldRecovery!(deviceId, start, { ...request, signal: controller.signal }),
      failure(status, code));
  }
});

test("field recovery cancels before dispatch and discards late success", async t => {
  const controller = new AbortController();
  const fetch = t.mock.method(globalThis, "fetch", async () => {
    const response = Response.json(pending);
    t.mock.method(response, "json", async () => {
      controller.abort();
      return pending;
    });
    return response;
  });
  const run = () => inventory.fieldRecovery!(deviceId, start, { ...request, signal: controller.signal });

  await assert.rejects(run(), { name: "AbortError" });
  assert.equal(fetch.mock.callCount(), 1);
  await assert.rejects(run(), { name: "AbortError" });
  assert.equal(fetch.mock.callCount(), 1);
});

test("console session passes through the optional field recovery support flag", async t => {
  const revision = "e".repeat(32);
  const headers = { "X-Rete-Session-Revision": revision, "X-Rete-Session-Remaining-Ms": "1800000" };
  const admin = { scopeRevision, principal: { id: actorId, role: "admin" } };
  let data: unknown;
  const fetch = t.mock.method(globalThis, "fetch", async (_url: string) => Response.json(data, { headers }));
  for (data of [admin, { ...admin, fieldRecoverySupported: true }]) {
    const session = await readConsoleSession(request.signal);
    assert.deepEqual(session.result, { ok: true, data });
    assert.equal(session.revision, revision);
    assert.equal(fetch.mock.calls.at(-1)!.arguments[0], "/api/management/me");
  }
});
