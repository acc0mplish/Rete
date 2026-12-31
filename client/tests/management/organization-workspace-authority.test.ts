import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { loadWorkspaceDuty, readWorkspaceDuty, type WorkspaceDuty } from "../../management/workspace/synthetic-duties.ts";

const origin = "https://127.0.0.1:18443", path = "/synthetic/organization/duties", url = origin + path;
const revision = "0123456789abcdef0123456789abcdef", maxAge = 5 * 60 * 1000, now = 1_800_000_000_000;
const principals = { admin: "admin", roster: "roster-admin", devices: "device-reader" } as const;
const duties = ["admin", "roster", "devices"] as const;
const headers = { "content-type": "application/json", "cache-control": "no-store" };
function duty(name: keyof typeof principals = "admin", syncedAt = now - 1000): WorkspaceDuty {
  return { organizationId: "synthetic-org", principalId: principals[name], scopeRevision: revision, duty: name, directorySyncedAt: syncedAt };
}
const wire = (name: keyof typeof principals = "admin", syncedAt = now - 1000) => JSON.stringify(duty(name, syncedAt));
const caller = () => new AbortController().signal;
function browser(t: TestContext, fetch: typeof window.fetch) {
  const context = { location: { origin }, origin, isSecureContext: true, fetch, top: {} };
  context.top = context;
  const previous = Object.getOwnPropertyDescriptor(globalThis, "window");
  Object.defineProperty(globalThis, "window", { value: context, configurable: true });
  t.after(() => { if (previous) Object.defineProperty(globalThis, "window", previous); else Reflect.deleteProperty(globalThis, "window"); });
  return context;
}
function harness(t: TestContext, initial: () => Promise<Response>) {
  let respond = initial;
  const calls: Array<{ input: unknown; init: RequestInit | undefined }> = [];
  const fetch = (async (input: unknown, init?: RequestInit) => { calls.push({ input, init }); return respond(); }) as unknown as typeof window.fetch;
  return { context: browser(t, fetch), calls, set: (next: () => Promise<Response>) => { respond = next; } };
}
function reply(body: BodyInit | null, options: { status?: number; url?: string; headers?: HeadersInit; redirected?: boolean } = {}) {
  const response = new Response(body, { status: options.status ?? 200, headers: options.headers ?? headers });
  Object.defineProperty(response, "url", { value: options.url ?? url });
  if (options.redirected) Object.defineProperty(response, "redirected", { value: true });
  return response;
}
test("readWorkspaceDuty accepts each bound identity, freezes it and enforces the five-minute boundary", () => {
  for (const name of duties) {
    const result = readWorkspaceDuty(duty(name), revision, now);
    assert.deepEqual(result, duty(name)); assert.equal(Object.isFrozen(result), true);
  }
  assert.equal(readWorkspaceDuty(duty("admin", now), revision, now).directorySyncedAt, now);
  assert.equal(readWorkspaceDuty(duty("admin", now - maxAge), revision, now).directorySyncedAt, now - maxAge);
  assert.throws(() => readWorkspaceDuty(duty("admin", now - maxAge - 1), revision, now), { status: 410 });
  assert.throws(() => readWorkspaceDuty(duty("admin", now + 1), revision, now), { status: 409 });
});

test("readWorkspaceDuty rejects wrong org, actor/duty pairs, fields, accessors and revision", () => {
  const valid = duty("admin");
  const missing = { ...valid };
  delete (missing as Partial<WorkspaceDuty>).principalId;
  const accessor = { ...valid };
  let reads = 0;
  Object.defineProperty(accessor, "duty", { enumerable: true, configurable: true, get() { reads++; return "admin"; } });
  const hidden = { ...valid };
  Object.defineProperty(hidden, "duty", { value: "admin", enumerable: false, configurable: true });
  const invalid: unknown[] = [null, undefined, [], "duty", new Date(now), missing, { ...valid, permissions: ["device.read"] },
    accessor, hidden, { ...valid, [Symbol("extra")]: true }, Object.assign(Object.create({ inherited: true }), valid),
    { ...valid, organizationId: "other-org" }, { ...valid, organizationId: "synthetic-org " }, { ...valid, duty: "viewer" },
    { ...valid, scopeRevision: revision.slice(1) }, { ...valid, scopeRevision: revision.toUpperCase() },
    { ...valid, directorySyncedAt: 0 }, { ...valid, directorySyncedAt: -1 }, { ...valid, directorySyncedAt: 1.5 },
    { ...valid, directorySyncedAt: Number.NaN }, { ...valid, directorySyncedAt: Number.POSITIVE_INFINITY },
    { ...valid, directorySyncedAt: String(now - 1000) }, { ...valid, directorySyncedAt: now + 1 }];
  for (const name of duties) for (const other of duties) if (other !== name) invalid.push({ ...valid, duty: name, principalId: principals[other] });
  for (const value of invalid) assert.throws(() => readWorkspaceDuty(value, revision, now), { status: 409 });
  assert.equal(reads, 0);
  assert.throws(() => readWorkspaceDuty(valid, revision.toUpperCase(), now), { status: 409 });
  assert.throws(() => readWorkspaceDuty(valid, revision + "\n", now), { status: 409 });
  for (const at of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
    assert.throws(() => readWorkspaceDuty(duty("admin", 1), revision, at), { status: 409 });
  }
});

test("loadWorkspaceDuty posts only duties and revision to the HTTPS loopback endpoint", async t => {
  t.mock.method(Date, "now", () => now);
  const h = harness(t, async () => reply(wire()));
  for (const name of duties) {
    h.set(async () => reply(wire(name)));
    const result = await loadWorkspaceDuty(revision, caller());
    assert.deepEqual(result, duty(name)); assert.equal(Object.isFrozen(result), true);
  }
  assert.equal(h.calls.length, duties.length);
  for (const { input, init } of h.calls) {
    assert.equal(input, url); assert.equal(init?.method, "POST"); assert.equal(init?.mode, "cors");
    assert.equal(init?.credentials, "same-origin"); assert.equal(init?.cache, "no-store"); assert.equal(init?.redirect, "error");
    assert.equal(init?.body, undefined); assert.ok(init?.signal instanceof AbortSignal);
    assert.deepEqual(init?.headers, { "X-Rete-Workspace-Action": "duties", "X-Rete-Session-Revision": revision });
  }
});

test("loadWorkspaceDuty rejects invalid revisions and unsafe browser origins before fetch", async t => {
  const h = harness(t, async () => reply(wire()));
  for (const bad of ["", revision.toUpperCase(), revision + "\n", revision.slice(1), "g".repeat(32), "a".repeat(31)]) {
    await assert.rejects(loadWorkspaceDuty(bad, caller()), { status: 409 });
  }
  for (const badOrigin of ["http://127.0.0.1:18443", "https://localhost:18443", "https://127.0.0.1",
    "https://127.0.0.1:0", "https://127.0.0.1:70000", "https://127.0.0.1:18443/"]) {
    h.context.location.origin = badOrigin; h.context.origin = badOrigin;
    await assert.rejects(loadWorkspaceDuty(revision, caller()), { status: 0 });
  }
  h.context.location.origin = origin; h.context.origin = origin;
  h.context.isSecureContext = false;
  await assert.rejects(loadWorkspaceDuty(revision, caller()), { status: 0 });
  h.context.isSecureContext = true; h.context.top = {};
  await assert.rejects(loadWorkspaceDuty(revision, caller()), { status: 0 });
  h.context.top = h.context; h.context.origin = "https://127.0.0.1:18444";
  await assert.rejects(loadWorkspaceDuty(revision, caller()), { status: 0 });
  assert.equal(h.calls.length, 0);
  Reflect.deleteProperty(globalThis, "window");
  await assert.rejects(loadWorkspaceDuty(revision, caller()), { status: 0 });
});

test("loadWorkspaceDuty rejects foreign response URLs, redirects and non-200 statuses", async t => {
  t.mock.method(Date, "now", () => now);
  const h = harness(t, async () => reply(wire()));
  const cases: Array<[Response, number]> = [
    [reply(wire(), { url: origin + "/elsewhere" }), 0], [reply(wire(), { url: "https://127.0.0.1:18444" + path }), 0],
    [reply(wire(), { url: "" }), 0], [reply(wire(), { redirected: true }), 0],
    [reply("private details", { status: 400 }), 400], [reply("private details", { status: 401 }), 401],
    [reply("private details", { status: 403 }), 403], [reply(null, { status: 204 }), 204],
    [reply("private details", { status: 503 }), 503]];
  for (const [response, status] of cases) {
    h.set(async () => response);
    await assert.rejects(loadWorkspaceDuty(revision, caller()), error => { assert.deepEqual(error, { status }); return true; });
  }
});

test("loadWorkspaceDuty denies malformed headers and corrupt or noncanonical wire", async t => {
  t.mock.method(Date, "now", () => now);
  const h = harness(t, async () => reply(wire()));
  for (const invalidHeaders of [{ "cache-control": "no-store" }, { "content-type": "application/json" },
    { ...headers, "content-type": "text/plain" }, { ...headers, "content-type": "application/json; charset=utf-8" },
    { ...headers, "content-type": "application/json, application/json" }, { ...headers, "cache-control": "public" },
    { ...headers, "content-length": "1025" }, { ...headers, "content-length": "1.5" }]) {
    h.set(async () => reply(wire(), { headers: invalidHeaders }));
    await assert.rejects(loadWorkspaceDuty(revision, caller()), { status: 409 });
  }
  const fields = duty("admin");
  const corrupt: Array<BodyInit | null> = [null, "", " ", "null", "[]", "not json", wire().slice(0, -1) + "\n",
    JSON.stringify({ ...fields, permissions: ["device.read"] }), JSON.stringify({ ...fields, extra: true }),
    JSON.stringify({ ...fields, principalId: "roster-admin" }), JSON.stringify({ ...fields, duty: "viewer" }),
    JSON.stringify({ ...fields, scopeRevision: "f".repeat(32) }), JSON.stringify({ ...fields, organizationId: "other-org" }),
    JSON.stringify({ principalId: "admin", organizationId: "synthetic-org", scopeRevision: revision,
      duty: "admin", directorySyncedAt: fields.directorySyncedAt }),
    wire().replace(`"directorySyncedAt":${fields.directorySyncedAt}`, `"directorySyncedAt":${fields.directorySyncedAt}.0`),
    "\uFEFF" + wire(), " " + wire(), wire().replace('"duty":"admin"', '"duty":"admin","duty":"admin"'),
    wire().replace('"duty":"admin"', '"duty":"\\u0061dmin"'), wire().replace('"organizationId"', '"organization\\u0049d"'),
    Uint8Array.of(0xff), " ".repeat(1025)];
  for (const body of corrupt) {
    h.set(async () => reply(body));
    await assert.rejects(loadWorkspaceDuty(revision, caller()), { status: 409 });
  }
  const consumed = reply(wire());
  await consumed.text();
  h.set(async () => consumed);
  await assert.rejects(loadWorkspaceDuty(revision, caller()), { status: 409 });
});

test("loadWorkspaceDuty binds the current clock and rejects future or expired wire timestamps", async t => {
  t.mock.method(Date, "now", () => now);
  const h = harness(t, async () => reply(wire()));
  h.set(async () => reply(wire("admin", now)));
  assert.equal((await loadWorkspaceDuty(revision, caller())).directorySyncedAt, now);
  h.set(async () => reply(wire("admin", now - maxAge)));
  assert.equal((await loadWorkspaceDuty(revision, caller())).directorySyncedAt, now - maxAge);
  h.set(async () => reply(wire("admin", now + 1)));
  await assert.rejects(loadWorkspaceDuty(revision, caller()), { status: 409 });
  h.set(async () => reply(wire("admin", now - maxAge - 1)));
  await assert.rejects(loadWorkspaceDuty(revision, caller()), { status: 410 });
});

test("loadWorkspaceDuty times out and discards late, stalled or caller-aborted requests", async t => {
  t.mock.method(Date, "now", () => now);
  const h = harness(t, async () => reply(wire()));
  const cancelledCaller = new AbortController();
  cancelledCaller.abort("private details");
  await assert.rejects(loadWorkspaceDuty(revision, cancelledCaller.signal), { status: 0 });
  assert.equal(h.calls.length, 0);
  const pendingFetch = Promise.withResolvers<Response>();
  h.set(() => pendingFetch.promise);
  const controller = new AbortController();
  const pending = loadWorkspaceDuty(revision, controller.signal);
  controller.abort("private details");
  pendingFetch.resolve(reply(wire()));
  await assert.rejects(pending, { status: 0 });
  const deadline = new AbortController();
  const timeout = t.mock.method(AbortSignal, "timeout", () => deadline.signal);
  const started = Promise.withResolvers<void>();
  let cancelled = false;
  h.set(async () => reply(new ReadableStream({
    pull() { started.resolve(); },
    cancel() { cancelled = true; },
  }, { highWaterMark: 0 })));
  const stalled = loadWorkspaceDuty(revision, caller());
  await started.promise;
  assert.deepEqual(timeout.mock.calls.map(call => call.arguments), [[5000]]);
  deadline.abort("private details");
  await assert.rejects(stalled, { status: 0 });
  assert.equal(cancelled, true);
});
