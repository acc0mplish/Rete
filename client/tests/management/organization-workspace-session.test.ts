import assert from "node:assert/strict";
import { test } from "node:test";
import { workspaceSession } from "../../management/workspace/session.ts";

const revision = "0123456789abcdef0123456789abcdef";
const payload = JSON.stringify({ scopeRevision: revision });
const headers = { "content-type": "application/json", "cache-control": "no-store" };
const failure = { message: "Workspace session request failed" };

test("current, login and logout use only the same-origin session endpoint", async t => {
  const fetchMock = t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) =>
    new Headers(init.headers).get("X-Rete-Workspace-Action") === "logout"
      ? new Response(null, { status: 204 })
      : new Response(payload, { headers }));

  assert.equal(await workspaceSession("current"), revision);
  assert.equal(await workspaceSession("login"), revision);
  assert.equal(await workspaceSession("logout", revision), null);
  assert.equal(fetchMock.mock.callCount(), 3);
  for (const [index, action] of ["current", "login", "logout"].entries()) {
    const [url, init] = fetchMock.mock.calls[index].arguments;
    assert.equal(url, "/synthetic/organization/session");
    assert.equal(init.method, "POST");
    assert.equal(init.mode, "cors");
    assert.equal(init.credentials, "same-origin");
    assert.equal(init.cache, "no-store");
    assert.equal(init.redirect, "error");
    assert.equal(init.body, undefined);
    assert.ok(init.signal instanceof AbortSignal);
    const expected = new Headers({ "X-Rete-Workspace-Action": action });
    if (action === "logout") expected.set("X-Rete-Session-Revision", revision);
    assert.deepEqual([...new Headers(init.headers)], [...expected]);
  }
});

test("rejects missing, malformed and stray revisions before fetch", async t => {
  const fetchMock = t.mock.method(globalThis, "fetch", async () => new Response());
  for (const value of [undefined, "", revision.toUpperCase(), revision + "\n", revision.slice(1)]) {
    await assert.rejects(workspaceSession("logout", value), failure);
  }
  await assert.rejects(workspaceSession("current", revision), failure);
  await assert.rejects(workspaceSession("login", revision), failure);
  assert.equal(fetchMock.mock.callCount(), 0);
});

test("only current maps 401 to null and only logout accepts 204", async t => {
  let status = 401;
  t.mock.method(globalThis, "fetch", async () =>
    status === 204 ? new Response(null, { status }) : new Response("private details", { status }));

  assert.equal(await workspaceSession("current"), null);
  for (status of [400, 401, 403, 405, 409, 503]) {
    await assert.rejects(workspaceSession("login"), failure);
    await assert.rejects(workspaceSession("logout", revision), failure);
    if (status !== 401) await assert.rejects(workspaceSession("current"), failure);
  }
  status = 204;
  await assert.rejects(workspaceSession("login"), failure);
  await assert.rejects(workspaceSession("current"), failure);
  status = 200;
  await assert.rejects(workspaceSession("logout", revision), failure);
});

function logoutReply(body: ReadableStream<unknown>): Response {
  return Object.defineProperty(new Response(null, { status: 204 }), "body", { value: body });
}

test("logout accepts Chromium's empty 204 stream only after EOF", async t => {
  let body: ReadableStream<unknown> = new ReadableStream({ start(controller) { controller.close(); } });
  t.mock.method(globalThis, "fetch", async () => logoutReply(body));
  assert.equal(await workspaceSession("logout", revision), null);
  for (const chunk of [Uint8Array.of(0), "private details", { byteLength: 0 }]) {
    body = new ReadableStream<unknown>({
      start(controller) {
        controller.enqueue(new Uint8Array(0));
        controller.enqueue(chunk);
        controller.close();
      },
    });
    await assert.rejects(workspaceSession("logout", revision), failure);
  }
  body = new ReadableStream({ start(controller) { controller.error(new Error("private details")); } });
  await assert.rejects(workspaceSession("logout", revision), failure);
});

test("logout rejects caller abort at EOF and deadline cancellation during a pending read", async t => {
  const deadline = new AbortController();
  const timeout = t.mock.method(AbortSignal, "timeout", () => deadline.signal);
  const caller = new AbortController();
  let body = new ReadableStream<Uint8Array>({
    pull(controller) {
      controller.close();
      caller.abort("private details");
    },
  }, { highWaterMark: 0 });
  t.mock.method(globalThis, "fetch", async () => logoutReply(body));
  await assert.rejects(workspaceSession("logout", revision, caller.signal), failure);
  assert.equal(caller.signal.aborted, true);

  let cancelled = false;
  body = new ReadableStream({
    pull() { deadline.abort("private details"); },
    cancel() { cancelled = true; },
  }, { highWaterMark: 0 });
  await assert.rejects(workspaceSession("logout", revision), failure);
  assert.equal(cancelled, true);
  assert.deepEqual(timeout.mock.calls.map(call => call.arguments), [[5000], [5000]]);
});

test("accepts only one lowercase hexadecimal scopeRevision in a bounded JSON response", async t => {
  let response: Response;
  t.mock.method(globalThis, "fetch", async () => response);
  response = new Response(` { "scopeRevision" : "${revision}" }\n`, { headers });
  assert.equal(await workspaceSession("login"), revision);

  for (const invalid of [
    "{}",
    "null",
    "[{}]",
    payload + "{}",
    payload + "\u2028",
    `\uFEFF${payload}`,
    `{"scopeRevision":"${revision}","scopeRevision":"${revision}"}`,
    `{"scopeRevision":"${revision}","scopeRevisio\\u006e":"${revision}"}`,
    JSON.stringify({ scopeRevision: revision, token: "private details" }),
    JSON.stringify({ scopeRevision: revision.toUpperCase() }),
    JSON.stringify({ scopeRevision: revision + "\n" }),
    JSON.stringify({ scopeRevision: revision.slice(1) }),
    " ".repeat(256) + payload,
  ]) {
    response = new Response(invalid, { headers });
    await assert.rejects(workspaceSession("current"), failure);
  }
  const invalidHeaderCases: HeadersInit[] = [
    { ...headers, "content-type": "text/plain" },
    { ...headers, "content-type": "application/json, application/json" },
    { ...headers, "cache-control": "public" },
    { "content-type": "application/json" },
  ];
  for (const invalidHeaders of invalidHeaderCases) {
    response = new Response(payload, { headers: invalidHeaders });
    await assert.rejects(workspaceSession("login"), failure);
  }
  response = new Response(Uint8Array.of(0xff), { headers });
  await assert.rejects(workspaceSession("current"), failure);
  response = new Response(payload, { headers, status: 201 });
  await assert.rejects(workspaceSession("login"), failure);
  response = new Response(payload, { headers });
  Object.defineProperty(response, "redirected", { value: true });
  await assert.rejects(workspaceSession("current"), failure);
});

test("fetch failures surface only the generic error", async t => {
  t.mock.method(globalThis, "fetch", async () => { throw new TypeError("private details"); });
  await assert.rejects(workspaceSession("login"), failure);
});

test("caller abort prevents dispatch and discards a late successful response", async t => {
  let resolveResponse!: (value: Response) => void;
  const fetchMock = t.mock.method(globalThis, "fetch", () => new Promise<Response>(resolve => {
    resolveResponse = resolve;
  }));
  const controller = new AbortController();
  const pending = workspaceSession("login", undefined, controller.signal);
  controller.abort("private details");
  resolveResponse(new Response(payload, { headers }));
  await assert.rejects(pending, failure);

  await assert.rejects(workspaceSession("current", undefined, controller.signal), failure);
  assert.equal(fetchMock.mock.callCount(), 1);
});

test("deadline covers fetch and cancels a stalled response stream", async t => {
  const deadline = new AbortController();
  const timeout = t.mock.method(AbortSignal, "timeout", () => deadline.signal);
  let sawSignal: AbortSignal | null | undefined;
  let cancelled = false;
  t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
    sawSignal = init.signal;
    return new Response(new ReadableStream({
      cancel() { cancelled = true; },
    }), { headers });
  });
  const caller = new AbortController();
  const pending = workspaceSession("current", undefined, caller.signal);
  await Promise.resolve();
  assert.deepEqual(timeout.mock.calls[0].arguments, [5000]);
  deadline.abort();
  await assert.rejects(pending, failure);
  assert.equal(sawSignal?.aborted, true);
  assert.equal(caller.signal.aborted, false);
  assert.equal(cancelled, true);
});
