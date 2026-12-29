import assert from "node:assert/strict";
import { test } from "node:test";
import { inventory as liveInventory } from "./inventory.ts";

type Request = { scopeRevision: string; signal: AbortSignal };
type ChangeRequest = Request & { sessionRevision: string };
type Command = { action: "pause" | "resume"; revision: string; sequence: number };
const inventory = liveInventory as typeof liveInventory & {
  getEnrollmentHold(request: Request): Promise<unknown>;
  changeEnrollmentHold(command: Command, request: ChangeRequest): Promise<unknown>;
};

test("inventory exposes the enrollment hold API", () => {
  assert.equal(typeof inventory.getEnrollmentHold, "function");
  assert.equal(typeof inventory.changeEnrollmentHold, "function");
});

const endpoint = "/api/management/enrollment-hold";
const scopeRevision = "a".repeat(64);
const request = { scopeRevision, signal: new AbortController().signal };
const sessionRevision = "e".repeat(32);
const changeRequest = { ...request, sessionRevision };
const initial = {
  scopeRevision, revision: "b".repeat(64), paused: false, sequence: 0,
  approved: 2, proofs: 3, codes: 4, changedAt: null as string | null,
};
const paused = {
  ...initial, revision: "c".repeat(64), paused: true, sequence: 1,
  approved: 0, proofs: 0, codes: 0, changedAt: "2026-12-29T00:00:00.001Z",
};
const resumed = {
  ...paused, revision: "d".repeat(64), paused: false, sequence: 2,
  changedAt: "2026-12-29T00:00:00.002Z",
};
const pause = { action: "pause", revision: initial.revision, sequence: initial.sequence } as const;
const resume = { action: "resume", revision: paused.revision, sequence: paused.sequence } as const;
const success = (data: unknown) => ({ ok: true, data });
const failure = (status: number, code: string) => ({ ok: false, error: { status, code } });
const unavailable = failure(503, "unavailable");

test("enrollment hold sends scoped GET and POST with only action and revision on the wire", async t => {
  const replies = [initial, paused, resumed];
  const fetch = t.mock.method(globalThis, "fetch", async (_url: string, _options: RequestInit) =>
    Response.json(replies.shift()));

  assert.deepEqual(await inventory.getEnrollmentHold(request), success(initial));
  assert.deepEqual(await inventory.changeEnrollmentHold(pause, changeRequest), success(paused));
  assert.deepEqual(await inventory.changeEnrollmentHold(resume, changeRequest), success(resumed));
  assert.equal(fetch.mock.callCount(), 3);
  for (const [index, command] of [null, pause, resume].entries()) {
    const [url, options] = fetch.mock.calls[index].arguments;
    assert.equal(url, endpoint);
    assert.equal(options.signal, request.signal);
    assert.equal(options.method ?? "GET", command ? "POST" : "GET");
    assert.equal(options.credentials, "same-origin");
    assert.equal(options.mode, "same-origin");
    assert.equal(options.redirect, "error");
    assert.equal(options.cache, "no-store");
    const headers = new Headers(options.headers);
    assert.equal(headers.get("accept"), "application/json");
    assert.equal(headers.get("x-rete-scope-revision"), scopeRevision);
    assert.equal(headers.get("X-Rete-Session-Revision"), command ? sessionRevision : null);
    assert.equal(headers.get("content-type"), command ? "application/json" : null);
    if (command) {
      assert.deepEqual(JSON.parse(options.body as string), { action: command.action, revision: command.revision });
    } else {
      assert.equal(options.body, undefined);
    }
  }
});

test("enrollment hold rejects malformed reads and mismatched scope", async t => {
  let body = "";
  t.mock.method(globalThis, "fetch", async () =>
    new Response(body, { headers: { "Content-Type": "application/json" } }));
  for (const data of [
    null, [], { ...initial, extra: true }, { ...initial, changedAt: undefined },
    { ...initial, paused: "false" }, { ...initial, revision: "B".repeat(64) },
    { ...initial, scopeRevision: "bad" }, { ...initial, sequence: -1 },
    { ...initial, approved: -1 }, { ...initial, proofs: 1.5 },
    { ...initial, codes: Number.MAX_SAFE_INTEGER + 1 },
    { ...paused, paused: false }, { ...paused, sequence: 2 },
    { ...paused, approved: 1 }, { ...paused, proofs: 1 }, { ...paused, codes: 1 },
    { ...initial, changedAt: paused.changedAt }, { ...paused, changedAt: null },
    { ...paused, changedAt: "2026-12-29T00:00:00Z" },
    { ...paused, changedAt: "2026-02-30T00:00:00.000Z" },
  ]) {
    body = JSON.stringify(data);
    assert.deepEqual(await inventory.getEnrollmentHold(request), unavailable, body);
  }
  for (body of ["{", JSON.stringify(initial).replace('"paused":false', '"paused":true,"paused":false')]) {
    assert.deepEqual(await inventory.getEnrollmentHold(request), unavailable, body);
  }
  body = JSON.stringify({ ...initial, scopeRevision: "e".repeat(64) });
  assert.deepEqual(await inventory.getEnrollmentHold(request), failure(403, "forbidden"));
});

test("enrollment hold checks the write response against the local command tuple", async t => {
  let reply = paused;
  t.mock.method(globalThis, "fetch", async () => Response.json(reply));
  for (reply of [resumed, { ...paused, sequence: 3 }, { ...paused, revision: pause.revision }]) {
    assert.deepEqual(await inventory.changeEnrollmentHold(pause, changeRequest), unavailable);
  }
});

test("enrollment hold preserves authorization status despite malformed bodies", async t => {
  let status = 401;
  t.mock.method(globalThis, "fetch", async () =>
    new Response('{"code":', { status, headers: { "Content-Type": "application/json" } }));
  for (const [expectedStatus, code] of [[401, "unauthenticated"], [403, "forbidden"]] as const) {
    status = expectedStatus;
    assert.deepEqual(await inventory.getEnrollmentHold(request), failure(status, code));
    assert.deepEqual(await inventory.changeEnrollmentHold(pause, changeRequest), failure(status, code));
  }
});

test("enrollment hold leaves retry explicit and returns stale-review for a repeated write", async t => {
  let calls = 0;
  const fetch = t.mock.method(globalThis, "fetch", async () => {
    calls++;
    if (calls === 1) throw new TypeError("response lost");
    return Response.json({ code: "stale-review" }, { status: 409 });
  });
  assert.deepEqual(await inventory.changeEnrollmentHold(pause, changeRequest), unavailable);
  assert.equal(fetch.mock.callCount(), 1);
  assert.deepEqual(await inventory.changeEnrollmentHold(pause, changeRequest), failure(409, "stale-review"));
  assert.equal(fetch.mock.callCount(), 2);
});

test("enrollment hold propagates abort before fetch and discards late success", async t => {
  let controller = new AbortController();
  const fetch = t.mock.method(globalThis, "fetch", async (_url: string, options: RequestInit) => {
    assert.equal(options.signal, controller.signal);
    controller.abort();
    return Response.json(options.method === "POST" ? paused : initial);
  });
  const operations = [
    (options: Request) => inventory.getEnrollmentHold(options),
    (options: Request) => inventory.changeEnrollmentHold(pause, { ...options, sessionRevision }),
  ];
  controller.abort();
  for (const run of operations) {
    await assert.rejects(run({ scopeRevision, signal: controller.signal }), { name: "AbortError" });
  }
  assert.equal(fetch.mock.callCount(), 0);
  for (const run of operations) {
    controller = new AbortController();
    await assert.rejects(run({ scopeRevision, signal: controller.signal }), { name: "AbortError" });
  }
  assert.equal(fetch.mock.callCount(), 2);
});

test("enrollment hold rejects invalid input without sending a request", async t => {
  const fetch = t.mock.method(globalThis, "fetch", async () => Response.json(initial));
  for (const invalidScope of ["", scopeRevision.toUpperCase(), scopeRevision + "\n"]) {
    const options = { ...request, scopeRevision: invalidScope };
    assert.equal((await inventory.getEnrollmentHold(options) as { ok: boolean }).ok, false);
    assert.equal((await inventory.changeEnrollmentHold(pause, { ...options, sessionRevision }) as { ok: boolean }).ok, false);
  }
  for (const command of [
    { ...pause, action: "start" }, { ...pause, revision: "old" },
    { ...pause, revision: pause.revision + "\n" }, { ...pause, sequence: -1 },
    { ...pause, sequence: 0.5 }, { ...pause, sequence: Number.MAX_SAFE_INTEGER + 1 },
  ]) {
    assert.equal((await inventory.changeEnrollmentHold(command as Command, changeRequest) as { ok: boolean }).ok, false);
  }
  for (const options of [
    request,
    ...["", sessionRevision.slice(1), sessionRevision + "0", sessionRevision.toUpperCase(),
      "g".repeat(32), sessionRevision + "\n", null, 123].map(value => ({
      ...request, sessionRevision: value,
    })),
  ]) {
    assert.deepEqual(await inventory.changeEnrollmentHold(pause, options as ChangeRequest),
      failure(400, "invalid-query"));
  }
  assert.equal(fetch.mock.callCount(), 0);
});
