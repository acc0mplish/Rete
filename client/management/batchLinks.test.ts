import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { inventory } from "./inventory.ts";

const get = inventory.getWatchBatch!;
const retry = inventory.retryWatchBatch!;
const operationId = "10000000-0000-4000-8000-000000000000";
const startedAt = "2026-12-27T00:15:00.000Z";
const scope = { scopeRevision: "synthetic-scope" };
const request = { ...scope, includeLinks: true };
const items = ["synthetic-a", "synthetic-b"].map((id, index) => ({
  id, generation: 1, state: "waiting", sequence: null, finishedAt: null,
  watchId: `20000000-0000-4000-8000-00000000000${index}`,
}));
const snapshotHash = createHash("sha256").update(JSON.stringify(
  items.map(({ id, generation }) => [id, generation]),
)).digest("hex");
const base = { ...scope, operationId, startedAt, snapshotHash, items };
const parent = {
  operationId: "30000000-0000-4000-8000-000000000000",
  startedAt: "2026-12-27T00:00:00.000Z", snapshotHash, targetCount: 2,
};
const first = {
  operationId: "40000000-0000-4000-8000-000000000000",
  startedAt: "2026-12-27T00:30:00.000Z", snapshotHash: "a".repeat(64), targetCount: 1,
};
const second = {
  ...first, operationId: "50000000-0000-4000-8000-000000000000", snapshotHash: "b".repeat(64),
};
const page = { ...base, links: { parent, children: [first, second] } };
const unavailable = { ok: false, error: { status: 503, code: "unavailable" } };
const invalid = { ok: false, error: { status: 400, code: "invalid-watch-batch" } };
const forbidden = { ok: false, error: { status: 403, code: "forbidden" } };
const notFound = { ok: false, error: { status: 404, code: "not-found" } };
const otherModes = [{ includeAttempts: true }, { includeFollowUp: true }, { includeBuilds: true }];

test("links uses a scoped GET with only the links mode header", async t => {
  let data: unknown = page;
  const fetch = t.mock.method(globalThis, "fetch", async (_url: string, _init: RequestInit) => Response.json(data));
  for (const mode of otherModes) {
    assert.deepEqual(await get(operationId, { ...request, ...mode }), invalid);
  }
  assert.deepEqual(await get("../invalid", request), notFound);
  assert.equal(fetch.mock.callCount(), 0);

  const signal = new AbortController().signal;
  assert.deepEqual(await get(operationId, { ...request, signal }), { ok: true, data: page });
  const [url, init] = fetch.mock.calls[0].arguments;
  assert.equal(url, "/api/management/report-watch-batches/" + operationId);
  assert.ok(init);
  assert.equal(init.method, "GET");
  assert.equal(init.body, undefined);
  assert.equal(init.signal, signal);
  assert.deepEqual(Object.fromEntries(new Headers(init.headers)), {
    accept: "application/json",
    "x-rete-scope-revision": scope.scopeRevision,
    "x-rete-watch-links": "1",
  });

  for (const links of [
    { parent: null, children: [] },
    { parent, children: [second, { ...first, startedAt }] },
    { parent, children: [{ ...first, targetCount: items.length, snapshotHash }] },
  ]) {
    data = { ...base, links };
    assert.deepEqual(await get(operationId, request), { ok: true, data });
  }
});

test("links rejects malformed summaries, inconsistent counts and hashes, and unordered or repeated links", async t => {
  let data: unknown;
  t.mock.method(globalThis, "fetch", async () => Response.json(data));
  const cases: [string, unknown][] = [
    ["extra links key", { ...page.links, extra: true }],
    ["missing parent", { children: [] }],
    ["non-array children", { parent, children: null }],
    ["extra summary key", { parent: { ...parent, extra: true }, children: [] }],
    ["invalid UUID", { parent: { ...parent, operationId: "synthetic-invalid" }, children: [] }],
    ["invalid UTC timestamp", { parent: { ...parent, startedAt: "2026-02-30T00:00:00.000Z" }, children: [] }],
    ["invalid hash", { parent: { ...parent, snapshotHash: "A".repeat(64) }, children: [] }],
    ["parent too small", { parent: { ...parent, targetCount: 1 }, children: [] }],
    ["parent too large", { parent: { ...parent, targetCount: 101 }, children: [] }],
    ["equal parent count with different hash", { parent: { ...parent, snapshotHash: first.snapshotHash }, children: [] }],
    ["parent after current", { parent: { ...parent, startedAt: first.startedAt }, children: [] }],
    ["current as parent", { parent: { ...parent, operationId }, children: [] }],
    ["current as child", { parent, children: [{ ...first, operationId }] }],
    ["parent reused as child", { parent, children: [{ ...first, operationId: parent.operationId }] }],
    ["duplicate child", { parent, children: [first, first] }],
    ["child before current", { parent, children: [{ ...first, startedAt: parent.startedAt }] }],
    ["child count zero", { parent, children: [{ ...first, targetCount: 0 }] }],
    ["fractional child count", { parent, children: [{ ...first, targetCount: 1.5 }] }],
    ["equal child count with different hash", { parent, children: [{ ...first, targetCount: 2 }] }],
    ["child sum exceeds current", { parent, children: [{ ...first, targetCount: 2, snapshotHash }, second] }],
    ["child times ascending", { parent, children: [{ ...first, startedAt }, second] }],
    ["child tie IDs descending", { parent, children: [second, first] }],
  ];
  for (const [label, links] of cases) {
    data = { ...base, links };
    assert.deepEqual(await get(operationId, request), unavailable, label);
  }
  data = { ...page, items: [...items].reverse() };
  assert.deepEqual(await get(operationId, request), unavailable, "current snapshot hash still verified");
});

test("links cannot mix with ordinary, extended, or retry responses", async t => {
  let data: unknown = page;
  const fetch = t.mock.method(globalThis, "fetch", async (_url: string, _init: RequestInit) => Response.json(data));
  assert.deepEqual(await get(operationId, { ...scope, includeLinks: false }), unavailable);
  const asOf = startedAt;
  const followUp = items.map(({ id }) => ({ id, status: "never-reported", lastReportAt: null, lastSequence: null }));
  const extendedPages = [
    { ...base, asOf, attempts: items.map(({ id, watchId }) => ({ id, watchId, attempts: [] })) },
    { ...base, asOf, followUp },
    { ...base, asOf, followUp, builds: items.map(({ id }) => ({ id, build: null })) },
  ];
  for (const [index, extended] of extendedPages.entries()) {
    data = { ...extended, links: page.links };
    assert.deepEqual(await get(operationId, { ...scope, ...otherModes[index] }), unavailable);
    assert.deepEqual(await get(operationId, request), unavailable);
  }

  const command = {
    operationId, asOf, snapshotHash,
    targets: items.map(({ id, generation }, index) => ({
      id, generation, watchId: `60000000-0000-4000-8000-00000000000${index}`,
      state: "expired" as const, status: "never-reported" as const, lastSequence: null,
    })),
  };
  data = page;
  assert.deepEqual(await retry(parent.operationId, command, request), unavailable);
  const [url, init] = fetch.mock.calls.at(-1)!.arguments;
  assert.equal(url, `/api/management/report-watch-batches/${parent.operationId}/retries`);
  assert.ok(init);
  assert.equal(init.method, "POST");
  assert.equal(new Headers(init.headers).has("X-Rete-Watch-Links"), false);

  data = base;
  assert.deepEqual(await retry(parent.operationId, command, request), { ok: true, data: base });
  assert.deepEqual(await get(operationId, request), unavailable);
  assert.deepEqual(await get(operationId, scope), { ok: true, data: base });
});

test("links preserves authorization, scope and operation checks", async t => {
  let status = 200;
  let data = { ...page, scopeRevision: "synthetic-other-scope" };
  t.mock.method(globalThis, "fetch", async () => Response.json(data, { status }));
  assert.deepEqual(await get(operationId, request), forbidden);
  data = { ...page, operationId: second.operationId };
  assert.deepEqual(await get(operationId, request), unavailable);
  status = 401;
  assert.deepEqual(await get(operationId, request), { ok: false, error: { status: 401, code: "unauthenticated" } });
  status = 403;
  assert.deepEqual(await get(operationId, request), forbidden);
  status = 404;
  assert.deepEqual(await get(operationId, request), notFound);
});

test("links forwards cancellation and discards a late successful response", async t => {
  const controller = new AbortController();
  let resolveResponse!: (response: Response) => void;
  const response = new Promise<Response>(resolve => { resolveResponse = resolve; });
  const fetch = t.mock.method(globalThis, "fetch", (_url: string, _init: RequestInit) => response);
  const pending = get(operationId, { ...request, signal: controller.signal });
  assert.equal(fetch.mock.calls[0]?.arguments[1]?.signal, controller.signal);
  controller.abort();
  resolveResponse(Response.json(page));
  await assert.rejects(pending, { name: "AbortError" });
  await assert.rejects(get(operationId, { ...request, signal: controller.signal }), { name: "AbortError" });
  assert.equal(fetch.mock.callCount(), 1);
});
