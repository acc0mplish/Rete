import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { inventory } from "./inventory.ts";

const get = inventory.getWatchBatch!;
const operationId = "12345678-abcd-4abc-8abc-123456789abc";
const scope = { scopeRevision: "scope" };
const optIn = { ...scope, includeFollowUp: true };
const startedAt = "2026-12-27T00:00:00.000Z";
const finishedAt = "2026-12-27T00:00:01.000Z";
const received = {
  id: "pc1", generation: 1, state: "received", finishedAt, sequence: 7,
  watchId: "23456789-abcd-4abc-8abc-123456789abc",
};
const busy = { id: "pc2", generation: 1, state: "busy", watchId: null, finishedAt: null, sequence: null };
const base = {
  ...scope, operationId, startedAt, items: [received, busy],
  snapshotHash: createHash("sha256").update('[["pc1",1],["pc2",1]]').digest("hex"),
};
const report = { id: received.id, status: "normal", lastReportAt: finishedAt, lastSequence: 7 };
const outage = { id: busy.id, status: "outage", lastReportAt: null, lastSequence: null };
const page = { ...base, asOf: "2026-12-27T00:00:03.000Z", followUp: [report, outage] };
const unavailable = { ok: false, error: { status: 503, code: "unavailable" } };
const forbidden = { ok: false, error: { status: 403, code: "forbidden" } };

test("follow-up requires GET opt-in and rejects a conflicting option before fetch", async t => {
  let data: unknown = page;
  const fetch = t.mock.method(globalThis, "fetch", async (_url: string, _init: RequestInit) => Response.json(data));
  assert.deepEqual(await get(operationId, { ...optIn, includeAttempts: true }),
    { ok: false, error: { status: 400, code: "invalid-watch-batch" } });
  assert.deepEqual(await get(operationId, optIn), { ok: true, data: page });
  assert.deepEqual(await get(operationId, { ...scope, includeFollowUp: false }), unavailable);
  assert.deepEqual(await get(operationId, { ...scope, includeAttempts: true }), unavailable);
  const command = { operationId, targets: base.items.map(({ id }) => ({ id, editVersion: "a".repeat(64) })) };
  assert.deepEqual(await inventory.startWatchBatch!(command, optIn), unavailable);
  data = base;
  assert.deepEqual(await get(operationId, optIn), unavailable);
  assert.deepEqual(await get(operationId, scope), { ok: true, data: base });
  assert.deepEqual(fetch.mock.calls.map(({ arguments: [, init] }) => {
    const headers = new Headers(init.headers);
    return [init.method, headers.get("X-Rete-Watch-Follow-Up"), headers.get("X-Rete-Watch-Attempts")];
  }), [["GET", "1", null], ["GET", null, null], ["GET", null, "1"],
    ["POST", null, null], ["GET", "1", null], ["GET", null, null]]);
});

test("follow-up validates exact shape, alignment, times, status, receipt and snapshot hash", async t => {
  let data: unknown;
  t.mock.method(globalThis, "fetch", async () => Response.json(data));
  for (const invalid of [
    { ...page, attempts: [] },
    { ...page, asOf: "2026-12-27T00:00:03Z" },
    { ...page, snapshotHash: "0".repeat(64) },
    { ...page, followUp: [outage, report] },
    { ...page, followUp: [report] },
    ...[
      { extra: true }, { status: "delayed" }, { lastSequence: 6 },
      { lastSequence: Number.MAX_SAFE_INTEGER + 1 }, { lastReportAt: startedAt },
      { lastReportAt: null }, { lastReportAt: "2026-02-30T00:00:00.000Z" },
      { lastReportAt: null, lastSequence: null, status: "suspended" },
    ].map(change => ({ ...page, followUp: [{ ...report, ...change }, outage] })),
    { ...page, followUp: [report, { ...outage, lastSequence: 1 }] },
  ]) {
    data = invalid;
    assert.deepEqual(await get(operationId, optIn), unavailable, JSON.stringify(invalid));
  }
  for (const [asOf, status] of [
    ["2026-12-26T23:59:59.999Z", "pending"],
    ["2026-12-27T00:03:01.000Z", "normal"],
    ["2026-12-27T00:03:01.001Z", "delayed"],
    ["2026-12-27T00:15:01.000Z", "delayed"],
    ["2026-12-27T00:15:01.001Z", "long-unreported"],
    [page.asOf, "suspended"],
  ]) {
    data = { ...page, asOf, followUp: [{ ...report, status }, outage] };
    assert.deepEqual(await get(operationId, optIn), { ok: true, data });
  }
});

test("follow-up preserves authorization errors and rejects a mismatched scope", async t => {
  let status = 200;
  t.mock.method(globalThis, "fetch", async () => Response.json({ ...page, scopeRevision: "other" }, { status }));
  assert.deepEqual(await get(operationId, optIn), forbidden);
  status = 403;
  assert.deepEqual(await get(operationId, optIn), forbidden);
  status = 401;
  assert.deepEqual(await get(operationId, optIn),
    { ok: false, error: { status: 401, code: "unauthenticated" } });
});
