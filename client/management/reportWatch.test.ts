import assert from "node:assert/strict";
import { test } from "node:test";
import { inventory } from "./inventory.ts";

const reportWatch = inventory.reportWatch!;
const request = { scopeRevision: "scope", signal: new AbortController().signal };
const path = "/api/management/report-watches/pc1";
const revision = "a".repeat(64);
const operationId = "12345678-abcd-4abc-8abc-123456789abc";
const start = { action: "start", revision, operationId } as const;
const cancel = { ...start, action: "cancel" } as const;
const waiting = {
  operationId, state: "waiting", canCancel: true, sequence: null, finishedAt: null,
  startedAt: "2026-12-27T00:00:00.000Z", expiresAt: "2026-12-27T00:15:00.000Z",
};
const finishedAt = "2026-12-27T00:00:01.000Z";
const view = { id: "pc1", generation: 1, revision, watch: waiting };
const unavailable = { ok: false, error: { status: 503, code: "unavailable" } };

test("report watch uses scoped bodyless GET and same-origin JSON POST", async t => {
  let data: unknown = { ...view, watch: null };
  const fetch = t.mock.method(globalThis, "fetch", async (_url: string, _init: RequestInit) => Response.json(data));
  assert.deepEqual(await reportWatch("pc1", null, request), { ok: true, data });
  const [url, get] = fetch.mock.calls[0].arguments;
  assert.equal(url, path);
  assert.equal(get.method, "GET");
  assert.equal(get.body, undefined);
  assert.equal(new Headers(get.headers).get("Content-Type"), null);
  for (const command of [start, cancel]) {
    data = command === start ? view : {
      ...view, watch: { ...waiting, state: "cancelled", canCancel: false, finishedAt },
    };
    assert.deepEqual(await reportWatch("pc1", command, request), { ok: true, data });
    const [postUrl, post] = fetch.mock.calls.at(-1)!.arguments;
    assert.equal(postUrl, path);
    assert.equal(post.method, "POST");
    assert.equal(post.referrerPolicy, "strict-origin");
    assert.deepStrictEqual(JSON.parse(post.body as string), command);
    assert.equal(new Headers(post.headers).get("Content-Type"), "application/json");
  }
  for (const { arguments: [, options] } of fetch.mock.calls) {
    assert.equal(options.credentials, "same-origin");
    assert.equal(options.mode, "same-origin");
    assert.equal(options.redirect, "error");
    assert.equal(options.cache, "no-store");
    assert.equal(options.signal, request.signal);
    const headers = new Headers(options.headers);
    assert.equal(headers.get("Accept"), "application/json");
    assert.equal(headers.get("X-Rete-Scope-Revision"), request.scopeRevision);
  }
  assert.equal(fetch.mock.callCount(), 3);
});

test("report watch accepts each valid state and rejects malformed DTOs", async t => {
  const terminal = { ...waiting, canCancel: false, finishedAt };
  const received = { ...terminal, state: "received", sequence: 2 };
  let data: unknown;
  t.mock.method(globalThis, "fetch", async () => Response.json(data));
  for (const watch of [
    waiting, { ...waiting, canCancel: false }, received,
    { ...terminal, state: "cancelled" }, { ...terminal, state: "interrupted", finishedAt: waiting.startedAt },
    { ...terminal, state: "expired", finishedAt: waiting.expiresAt },
  ]) {
    data = { ...view, watch };
    assert.deepEqual(await reportWatch("pc1", null, request), { ok: true, data });
  }
  for (data of [
    null, [], { ...view, extra: true }, { ...view, watch: undefined },
    { ...view, id: "pc2" }, { ...view, revision: "invalid" },
    ...[0, 1.5, "1", Number.MAX_SAFE_INTEGER + 1].map(generation => ({ ...view, generation })),
    ...[
      { extra: true }, { sequence: undefined }, { operationId: operationId.toUpperCase() },
      { operationId: operationId.replace("-4abc-", "-5abc-") }, { state: "unknown" },
      { canCancel: 1 }, { finishedAt }, { sequence: 1 },
      { startedAt: "2026-12-27T00:00:00Z" }, { startedAt: "2026-12-27T00:00:00.000+00:00" },
      { expiresAt: finishedAt }, { startedAt: "2026-02-30T00:00:00.000Z", expiresAt: "2026-03-02T00:15:00.000Z" },
      { ...received, canCancel: true }, { ...received, sequence: 0 },
      { ...received, sequence: Number.MAX_SAFE_INTEGER + 1 }, { ...received, sequence: 1.5 },
      { ...received, finishedAt: "2026-12-26T23:59:59.999Z" },
      { ...received, finishedAt: waiting.expiresAt }, { ...terminal, state: "expired" },
      { ...terminal, state: "cancelled", sequence: 2 }, { ...terminal, state: "interrupted", finishedAt: null },
    ].map(change => ({ ...view, watch: { ...waiting, ...change } })),
  ]) {
    assert.deepEqual(await reportWatch("pc1", null, request), unavailable);
  }
});

test("report watch matches POST to the command and accepts terminal start replay", async t => {
  const cancelled = { ...waiting, state: "cancelled", canCancel: false, finishedAt };
  let data: unknown = { ...view, watch: cancelled };
  t.mock.method(globalThis, "fetch", async () => Response.json(data));
  assert.deepEqual(await reportWatch("pc1", start, request), { ok: true, data });
  for (data of [
    { ...view, watch: null }, { ...view, revision: "b".repeat(64) },
    { ...view, watch: { ...waiting, operationId: operationId.replace(/^1/, "2") } },
    { ...view, watch: { ...waiting, canCancel: false } },
  ]) {
    assert.deepEqual(await reportWatch("pc1", start, request), unavailable);
  }
  data = view;
  assert.deepEqual(await reportWatch("pc1", cancel, request), unavailable);
});

test("report watch rejects invalid outbound IDs and revisions before fetching", async t => {
  const fetch = t.mock.method(globalThis, "fetch", async () => Response.json(view));
  assert.deepEqual(await reportWatch("../pc1", null, request), {
    ok: false, error: { status: 404, code: "not-found" },
  });
  for (const command of [{ ...start, operationId: operationId + "\n" }, { ...start, revision: "old" }]) {
    assert.deepEqual(await reportWatch("pc1", command, request), {
      ok: false, error: { status: 400, code: "invalid-watch" },
    });
  }
  assert.equal(fetch.mock.callCount(), 0);
});

test("report watch preserves permission failures after abort and does not retry a lost POST", async t => {
  let status = 400;
  let code = "invalid-watch";
  let controller = new AbortController();
  const fetch = t.mock.method(globalThis, "fetch", async () => {
    if (status === 503) throw new TypeError("connection lost");
    if (status === 401 || status === 403) {
      controller.abort();
      return new Response(new ReadableStream(), { status });
    }
    return Response.json({ code }, { status });
  });
  const run = () => reportWatch("pc1", start, { ...request, signal: controller.signal });
  assert.deepEqual(await run(), { ok: false, error: { status, code } });
  status = 409;
  code = "stale-watch";
  assert.deepEqual(await run(), { ok: false, error: { status, code } });
  code = "unrecognized";
  assert.deepEqual(await run(), unavailable);
  status = 404;
  assert.deepEqual(await run(), { ok: false, error: { status, code: "not-found" } });
  for (const error of [{ status: 401, code: "unauthenticated" }, { status: 403, code: "forbidden" }]) {
    ({ status } = error);
    controller = new AbortController();
    assert.deepEqual(await run(), { ok: false, error });
  }
  await assert.rejects(run(), { name: "AbortError" });
  controller = new AbortController();
  status = 503;
  const calls = fetch.mock.callCount();
  assert.deepEqual(await run(), unavailable);
  assert.equal(fetch.mock.callCount(), calls + 1);
});
