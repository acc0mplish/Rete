import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { inventory } from "./inventory.ts";

const start = inventory.startWatchBatch!;
const read = inventory.getWatchBatch!;
const endpoint = "/api/management/report-watch-batches";
const operationId = "12345678-abcd-4abc-8abc-123456789abc";
const request = { scopeRevision: "scope" };
const startedAt = "2026-12-27T00:00:00.000Z";
const finishedAt = "2026-12-27T00:00:01.000Z";
const waiting = {
  id: "pc1", generation: 1, state: "waiting", watchId: "23456789-abcd-4abc-8abc-123456789abc",
  finishedAt: null, sequence: null,
};
const busy = { id: "pc2", generation: 2, state: "busy", watchId: null, finishedAt: null, sequence: null };
const command = {
  operationId,
  targets: [waiting, busy].map(({ id }) => ({ id, editVersion: "a".repeat(64) })),
};
const unavailable = { ok: false, error: { status: 503, code: "unavailable" } };
const invalid = { ok: false, error: { status: 400, code: "invalid-watch-batch" } };
const forbidden = { ok: false, error: { status: 403, code: "forbidden" } };

function page(items: readonly { id: string; generation: number }[] = [waiting, busy]) {
  const snapshotHash = createHash("sha256").update(JSON.stringify(
    items.map(({ id, generation }) => [id, generation]),
  )).digest("hex");
  return { scopeRevision: request.scopeRevision, operationId, startedAt, snapshotHash, items };
}

test("batch routes use exact scoped POST and bodyless GET without retry after response loss", async t => {
  const refreshed = { scopeRevision: "new-scope", signal: new AbortController().signal };
  const fetch = t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
    if (init.method === "POST") throw new Error("response lost");
    return Response.json({ ...page(), scopeRevision: refreshed.scopeRevision });
  });
  assert.deepEqual(await start(command, request), unavailable);
  assert.equal(fetch.mock.callCount(), 1);
  assert.deepEqual(await read(operationId, refreshed), {
    ok: true, data: { ...page(), scopeRevision: refreshed.scopeRevision },
  });
  const [[postUrl, post], [getUrl, get]] = fetch.mock.calls.map(call => call.arguments);
  assert.equal(postUrl, endpoint);
  assert.equal(post.method, "POST");
  assert.equal(post.referrerPolicy, "strict-origin");
  assert.deepEqual(JSON.parse(post.body as string), command);
  assert.equal(new Headers(post.headers).get("Content-Type"), "application/json");
  assert.equal(new Headers(post.headers).get("X-Rete-Scope-Revision"), request.scopeRevision);
  assert.equal(getUrl, endpoint + "/" + operationId);
  assert.equal(get.method, "GET");
  assert.equal(get.body, undefined);
  assert.equal(get.signal, refreshed.signal);
  assert.equal(new Headers(get.headers).get("Content-Type"), null);
  assert.equal(new Headers(get.headers).get("X-Rete-Scope-Revision"), refreshed.scopeRevision);
  for (const options of [post, get]) {
    assert.equal(options.credentials, "same-origin");
    assert.equal(options.cache, "no-store");
    assert.equal(options.redirect, "error");
    assert.equal(options.mode, "same-origin");
    assert.equal(new Headers(options.headers).get("Accept"), "application/json");
  }
});

test("batch validates scope, exact keys, target order, uniqueness and snapshot hash", async t => {
  let data: unknown = page();
  t.mock.method(globalThis, "fetch", async () => Response.json(data));
  assert.deepEqual(await start(command, request), { ok: true, data });
  data = page([busy, waiting]);
  assert.deepEqual(await start(command, request), unavailable);
  assert.deepEqual(await read(operationId, request), { ok: true, data });
  data = { ...page(), scopeRevision: "other" };
  assert.deepEqual(await read(operationId, request), forbidden);
  for (data of [
    { ...page(), extra: true }, { ...page(), scopeRevision: null }, { ...page(), startedAt: "2026-02-30T00:00:00.000Z" },
    { ...page(), operationId: waiting.watchId }, { ...page(), snapshotHash: "0".repeat(64) },
    page([]), page([waiting, { ...waiting, generation: 2 }]),
    page([waiting, { ...waiting, id: "pc2" }]),
    page([{ ...waiting, id: "pc1/" }]), page([{ ...waiting, generation: 0 }]),
  ]) {
    assert.deepEqual(await read(operationId, request), unavailable);
  }
  const many = Array.from({ length: 100 }, (_, index) => ({ ...busy, id: `pc${index}` }));
  data = page(many);
  assert.deepEqual(await read(operationId, request), { ok: true, data });
  data = page([...many, { ...busy, id: "overflow" }]);
  assert.deepEqual(await read(operationId, request), unavailable);
});

test("batch validates state-specific watch IDs, timestamps and sequence", async t => {
  let data: unknown;
  t.mock.method(globalThis, "fetch", async () => Response.json(data));
  const received = { ...waiting, state: "received", finishedAt, sequence: 1 };
  for (const item of [
    waiting, busy, { ...busy, state: "suspended" }, received,
    { ...waiting, state: "cancelled", finishedAt },
    { ...waiting, state: "interrupted", finishedAt: startedAt },
    { ...waiting, state: "expired", finishedAt: "2026-12-27T00:15:00.000Z" },
  ]) {
    data = page([item]);
    assert.deepEqual(await read(operationId, request), { ok: true, data });
  }
  for (const item of [
    { ...waiting, state: "unknown" }, { ...waiting, extra: true }, { ...waiting, finishedAt },
    { ...waiting, watchId: null }, { ...waiting, watchId: waiting.watchId.toUpperCase() },
    { ...busy, watchId: waiting.watchId }, { ...busy, sequence: undefined },
    { ...received, sequence: 0 }, { ...received, sequence: Number.MAX_SAFE_INTEGER + 1 },
    { ...received, finishedAt: "2026-12-27T00:00:01Z" },
    { ...received, finishedAt: "2026-12-26T23:59:59.999Z" },
    { ...received, finishedAt: "2026-12-27T00:15:00.000Z" },
    { ...waiting, state: "expired", finishedAt },
  ]) {
    data = page([item]);
    assert.deepEqual(await read(operationId, request), unavailable);
  }
});

test("batch distinguishes explicit API errors, rejects invalid inputs and prioritizes auth over abort", async t => {
  let status = 400;
  let code = "invalid-watch-batch";
  let abort: AbortController | undefined;
  const fetch = t.mock.method(globalThis, "fetch", async () => {
    abort?.abort();
    return Response.json({ code }, { status });
  });
  assert.deepEqual(await start({ ...command, targets: [command.targets[0], command.targets[0]] }, request), invalid);
  assert.deepEqual(await start({ ...command, targets: [] }, request), invalid);
  assert.deepEqual(await start({ ...command, operationId: operationId.toUpperCase() }, request), invalid);
  const missing = { ok: false, error: { status: 404, code: "not-found" } };
  assert.deepEqual(await read("../bad", request), missing);
  assert.equal(fetch.mock.callCount(), 0);
  assert.deepEqual(await start(command, request), invalid);
  status = 409;
  code = "stale-watch-batch";
  assert.deepEqual(await start(command, request), { ok: false, error: { status, code } });
  code = "unknown";
  assert.deepEqual(await start(command, request), unavailable);
  status = 404;
  assert.deepEqual(await read(operationId, request), missing);
  status = 401;
  abort = new AbortController();
  assert.deepEqual(await start(command, { ...request, signal: abort.signal }), {
    ok: false, error: { status: 401, code: "unauthenticated" },
  });
  status = 403;
  abort = new AbortController();
  assert.deepEqual(await read(operationId, { ...request, signal: abort.signal }), forbidden);
});
