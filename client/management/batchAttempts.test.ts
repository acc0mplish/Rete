import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { inventory } from "./inventory.ts";

const get = inventory.getWatchBatch!;
const start = inventory.startWatchBatch!;
const operationId = "12345678-abcd-4abc-8abc-123456789abc";
const watchId = "23456789-abcd-4abc-8abc-123456789abc";
const scope = { scopeRevision: "scope" };
const optIn = { ...scope, includeAttempts: true };
const startedAt = "2026-12-27T00:00:00.000Z";
const asOf = "2026-12-27T00:00:03.000Z";
const reversed = "2026-12-26T23:59:59.999Z";
const waiting = { id: "pc1", generation: 1, state: "waiting", watchId, finishedAt: null, sequence: null };
const busy = { id: "pc2", generation: 1, state: "busy", watchId: null, finishedAt: null, sequence: null };
const base = {
  ...scope, operationId, startedAt, items: [waiting, busy],
  snapshotHash: createHash("sha256").update('[["pc1",1],["pc2",1]]').digest("hex"),
};
const started = {
  attempt: 1, state: "started", sequence: 7, claimedAt: startedAt,
  startedAt: "2026-12-27T00:00:01.000Z", expiresAt: "2026-12-27T00:01:00.000Z",
};
const entry = { id: waiting.id, watchId, attempts: [started] };
const exclusion = { id: busy.id, watchId: null, attempts: [] };
const page = { ...base, asOf, attempts: [entry, exclusion] };
const unavailable = { ok: false, error: { status: 503, code: "unavailable" } };

test("only an explicit GET opt-in sends the attempts header and requires the matching response shape", async t => {
  let data: unknown = page;
  const fetch = t.mock.method(globalThis, "fetch", async (_url: string, _init: RequestInit) => Response.json(data));
  assert.deepEqual(await get(operationId, optIn), { ok: true, data: page });
  assert.deepEqual(await get(operationId, scope), unavailable);
  assert.deepEqual(await get(operationId, { ...scope, includeAttempts: false }), unavailable);
  const command = { operationId, targets: base.items.map(({ id }) => ({ id, editVersion: "a".repeat(64) })) };
  assert.deepEqual(await start(command, optIn), unavailable);
  data = base;
  assert.deepEqual(await get(operationId, optIn), unavailable);
  assert.deepEqual(await get(operationId, scope), { ok: true, data: base });
  assert.deepEqual(fetch.mock.calls.map(({ arguments: [, init] }) =>
    [init.method, new Headers(init.headers).get("X-Rete-Watch-Attempts")]),
  [["GET", "1"], ["GET", null], ["GET", null], ["POST", null], ["GET", "1"], ["GET", null]]);
});

test("selected snapshots validate time, exact entries, alignment, exclusions and snapshot hash", async t => {
  let data: unknown;
  t.mock.method(globalThis, "fetch", async () => Response.json(data));
  for (const invalid of [
    { ...page, asOf: "2026-12-27T00:00:03Z" },
    { ...page, asOf: reversed },
    { ...page, snapshotHash: "0".repeat(64) },
    { ...page, attempts: [exclusion, entry] },
    { ...page, attempts: [entry] },
    { ...page, attempts: [{ ...entry, watchId: operationId }, exclusion] },
    { ...page, attempts: [{ ...entry, extra: true }, exclusion] },
    { ...page, attempts: [entry, { ...exclusion, attempts: [started] }] },
    { ...page, attempts: [{ ...entry, attempts: [{ ...started, attempt: 2 }] }, exclusion] },
  ]) {
    data = invalid;
    assert.deepEqual(await get(operationId, optIn), unavailable);
  }
  data = { ...page, scopeRevision: "other" };
  assert.deepEqual(await get(operationId, optIn), { ok: false, error: { status: 403, code: "forbidden" } });
});

test("attempt results match receipt timing and sequence and preserve settled results on clock reversal", async t => {
  const received = { ...waiting, state: "received", finishedAt: asOf, sequence: 7 };
  const interrupted = { ...waiting, state: "interrupted", finishedAt: startedAt };
  const matching = { ...started, state: "received" };
  const checking = { ...started, state: "checking" };
  let data: unknown;
  t.mock.method(globalThis, "fetch", async () => Response.json(data));
  for (const [item, time, attempt] of [
    [received, asOf, matching],
    [received, reversed, matching],
    [received, asOf, { ...checking, sequence: 8 }],
    [interrupted, reversed, checking],
    [interrupted, reversed, { ...checking, startedAt: null }],
  ] as const) {
    data = { ...page, items: [item, busy], asOf: time, attempts: [{ ...entry, attempts: [attempt] }, exclusion] };
    assert.deepEqual(await get(operationId, optIn), { ok: true, data });
  }
  for (const [item, attempt] of [
    [interrupted, matching],
    [interrupted, started],
    [received, { ...matching, sequence: 8 }],
    [{ ...received, finishedAt: startedAt }, matching],
  ] as const) {
    data = { ...page, items: [item, busy], attempts: [{ ...entry, attempts: [attempt] }, exclusion] };
    assert.deepEqual(await get(operationId, optIn), unavailable);
  }
});
