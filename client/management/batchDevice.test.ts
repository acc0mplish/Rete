import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import type { BatchDeviceDetail, BatchWatchItem, BatchWatchPage } from "../src/components/management/contracts.ts";
import { inventory } from "./inventory.ts";

const read = inventory.getBatchDevice!;
const scopeRevision = "scope";
const operationId = "12345678-abcd-4abc-8abc-123456789abc";
const startedAt = "2026-12-27T00:00:00.000Z";
const finishedAt = "2026-12-27T00:00:01.000Z";
const waiting = {
  id: "pc1", generation: 1, state: "waiting", watchId: "23456789-abcd-4abc-8abc-123456789abc",
  finishedAt: null, sequence: null,
} satisfies BatchWatchItem;
const busy = {
  id: "pc2", generation: 2, state: "busy", watchId: null, finishedAt: null, sequence: null,
} satisfies BatchWatchItem;
const received = { ...waiting, state: "received", finishedAt, sequence: 3 } satisfies BatchWatchItem;
const snapshotHash = createHash("sha256").update(JSON.stringify([[waiting.id, 1], [busy.id, 2]])).digest("hex");
const page: BatchWatchPage = { scopeRevision, operationId, startedAt, snapshotHash, items: [waiting, busy] };
const detail = {
  scopeRevision, operationId, startedAt, snapshotHash, asOf: finishedAt,
  item: received, status: "normal", lastReportAt: finishedAt, lastSequence: 3,
} satisfies BatchDeviceDetail;
const unavailable = { ok: false, error: { status: 503, code: "unavailable" } };
const forbidden = { ok: false, error: { status: 403, code: "forbidden" } };
const notFound = { ok: false, error: { status: 404, code: "not-found" } };
const request = () => ({ scopeRevision, signal: new AbortController().signal });

test("batch device uses scoped bodyless GET and forwards 404", async t => {
  let response = Response.json(detail);
  const fetch = t.mock.method(globalThis, "fetch", async (_url: string, _init: RequestInit) => response);
  const options = request();
  assert.deepEqual(await read(page, waiting.id, options), { ok: true, data: detail });
  const [url, init] = fetch.mock.calls[0]!.arguments;
  assert.equal(url, "/api/management/batch-device?operation=" + operationId + "&device=pc1");
  assert.equal(init.method ?? "GET", "GET");
  assert.equal(init.body, undefined);
  assert.equal(init.signal, options.signal);
  assert.equal(init.credentials, "same-origin");
  assert.equal(init.cache, "no-store");
  assert.equal(init.redirect, "error");
  assert.equal(new Headers(init.headers).get("X-Rete-Scope-Revision"), scopeRevision);
  assert.deepEqual(await read(page, "missing", options), notFound);
  assert.deepEqual(await read(page, waiting.id, { ...options, scopeRevision: "other" }), forbidden);
  for (const [source, id] of [[page, "bad/id"], [{ ...page, operationId: "invalid" }, waiting.id]] as const) {
    assert.deepEqual(await read(source, id, options), { ok: false, error: { status: 400, code: "invalid-query" } });
  }
  assert.equal(fetch.mock.callCount(), 1);
  response = new Response(null, { status: 404 });
  assert.deepEqual(await read(page, waiting.id, options), notFound);
});

test("batch device rejects altered response fields and bindings", async t => {
  let data: unknown;
  t.mock.method(globalThis, "fetch", async () => Response.json(data));
  data = { ...detail, scopeRevision: "other" };
  assert.deepEqual(await read(page, waiting.id, request()), forbidden);
  for (data of [
    null, { ...detail, scopeRevision: null }, { ...detail, extra: true },
    { ...detail, operationId: received.watchId }, { ...detail, startedAt: finishedAt },
    { ...detail, snapshotHash: createHash("sha256").update('[["pc1",1]]').digest("hex") },
    { ...detail, asOf: "2026-02-30T00:00:00.000Z" }, { ...detail, asOf: finishedAt.replace(".000", "") },
    { ...detail, item: busy }, { ...detail, item: { ...received, generation: 2 } },
    { ...detail, item: { ...received, watchId: operationId } },
    { ...detail, item: { ...received, extra: true } },
    { ...detail, item: { ...received, finishedAt: "2026-12-27T00:15:00.000Z" } },
    { ...detail, item: { ...waiting, state: "expired", finishedAt } },
  ]) {
    assert.deepEqual(await read(page, waiting.id, request()), unavailable);
  }
});

test("batch device retains excluded and terminal items", async t => {
  let data: unknown;
  t.mock.method(globalThis, "fetch", async () => Response.json(data));
  const excluded = { ...detail, item: busy, status: "outage", lastReportAt: null, lastSequence: null };
  data = excluded;
  assert.deepEqual(await read(page, busy.id, request()), { ok: true, data });
  data = { ...excluded, item: { ...busy, state: "suspended" } };
  assert.deepEqual(await read(page, busy.id, request()), unavailable);

  const terminalPage = { ...page, items: [received, busy] };
  data = { ...detail, lastSequence: 4 };
  assert.deepEqual(await read(terminalPage, received.id, request()), { ok: true, data });
  for (const item of [
    waiting, { ...received, sequence: 4 }, { ...received, finishedAt: startedAt },
    { ...received, state: "cancelled", sequence: null },
  ]) {
    data = { ...detail, lastSequence: 5, item };
    assert.deepEqual(await read(terminalPage, received.id, request()), unavailable);
  }
});

test("batch device checks report age, evidence pairs, and received sequence", async t => {
  let data: unknown;
  t.mock.method(globalThis, "fetch", async () => Response.json(data));
  for (const [elapsed, status] of [
    [-1, "pending"], [0, "normal"], [180_000, "normal"], [180_001, "delayed"],
    [900_000, "delayed"], [900_001, "long-unreported"], [0, "outage"], [0, "suspended"],
  ] as const) {
    data = { ...detail, asOf: new Date(Date.parse(finishedAt) + elapsed).toISOString(), status };
    assert.deepEqual(await read(page, waiting.id, request()), { ok: true, data });
  }
  data = {
    ...detail, asOf: "2026-12-26T23:59:59.999Z",
    item: { ...waiting, state: "interrupted", finishedAt: startedAt },
    status: "never-reported", lastSequence: null, lastReportAt: null,
  };
  assert.deepEqual(await read(page, waiting.id, request()), { ok: true, data });
  for (const change of [
    { lastSequence: null }, { lastReportAt: null }, { lastSequence: 2 }, { lastReportAt: startedAt },
    { lastSequence: 0 }, { lastSequence: 3.5 }, { lastSequence: Number.MAX_SAFE_INTEGER + 1 },
    { lastReportAt: "invalid" }, { status: "pending" }, { status: "delayed" },
    { lastReportAt: null, lastSequence: null, status: "suspended" },
  ]) {
    data = { ...detail, ...change };
    assert.deepEqual(await read(page, waiting.id, request()), unavailable);
  }
});

test("batch device reports authentication errors even when cancelled", async t => {
  let status = 401;
  let controller = new AbortController();
  t.mock.method(globalThis, "fetch", async () => {
    controller.abort();
    return new Response(null, { status });
  });
  for (const [code, errorCode] of [[401, "unauthenticated"], [403, "forbidden"]] as const) {
    status = code;
    controller = new AbortController();
    assert.deepEqual(await read(page, waiting.id, { scopeRevision, signal: controller.signal }), {
      ok: false, error: { status, code: errorCode },
    });
  }
  status = 404;
  controller = new AbortController();
  await assert.rejects(read(page, waiting.id, { scopeRevision, signal: controller.signal }), { name: "AbortError" });
});
