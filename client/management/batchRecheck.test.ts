import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { inventory } from "./inventory.ts";

const operationId = "12345678-abcd-4abc-8abc-123456789abc";
const request = { scopeRevision: "synthetic-scope", includeFollowUp: true };
const get = inventory.getWatchBatch!;
const items = [
  {
    id: "synthetic-expired", generation: 1, state: "expired", sequence: null,
    watchId: "23456789-abcd-4abc-8abc-123456789abc", finishedAt: "2026-12-27T00:15:00.000Z",
  },
  {
    id: "synthetic-busy", generation: 1, state: "busy", sequence: null,
    watchId: null, finishedAt: null,
  },
];
const before = {
  scopeRevision: request.scopeRevision,
  operationId,
  startedAt: "2026-12-27T00:00:00.000Z",
  snapshotHash: createHash("sha256").update(JSON.stringify(items.map(({ id, generation }) => [id, generation])))
    .digest("hex"),
  items,
  asOf: "2026-12-27T00:15:01.000Z",
  followUp: items.map(({ id }) => ({ id, status: "never-reported", lastReportAt: null, lastSequence: null })),
};
const after = {
  ...before,
  asOf: "2026-12-27T00:15:03.000Z",
  followUp: [
    { id: items[0].id, status: "normal", lastReportAt: "2026-12-27T00:15:02.000Z", lastSequence: 1 },
    before.followUp[1],
  ],
};

test("recheck reads the same operation twice with GET and returns fresh evidence", async t => {
  const fetch = t.mock.method(globalThis, "fetch", async (_url: string, _init: RequestInit) => Response.json(before));
  fetch.mock.mockImplementationOnce(async () => Response.json(after), 1);

  assert.deepEqual(await get(operationId, request), { ok: true, data: before });
  assert.deepEqual(await get(operationId, request), { ok: true, data: after });

  assert.equal(fetch.mock.callCount(), 2);
  for (const { arguments: [url, init] } of fetch.mock.calls) {
    assert.equal(url, "/api/management/report-watch-batches/" + operationId);
    assert.ok(init);
    assert.equal(init.method, "GET");
    assert.equal(init.body, undefined);
    const headers = new Headers(init.headers);
    assert.equal(headers.get("X-Rete-Watch-Follow-Up"), "1");
    assert.equal(headers.get("X-Rete-Scope-Revision"), request.scopeRevision);
  }
});

test("recheck discards a successful response for a different operation", async t => {
  t.mock.method(globalThis, "fetch", async () => Response.json({
    ...after, operationId: "34567890-abcd-4abc-8abc-123456789abc",
  }));

  assert.deepEqual(await get(operationId, request), { ok: false, error: { status: 503, code: "unavailable" } });
});

test("cancelling an in-flight recheck discards a late response", async t => {
  const controller = new AbortController();
  let resolveResponse!: (response: Response) => void;
  const response = new Promise<Response>(resolve => { resolveResponse = resolve; });
  const fetch = t.mock.method(globalThis, "fetch", (_url: string, _init: RequestInit) => response);

  const pending = get(operationId, { ...request, signal: controller.signal });
  assert.equal(fetch.mock.calls[0]?.arguments[1]?.signal, controller.signal);
  controller.abort();
  resolveResponse(Response.json(after));

  await assert.rejects(pending, { name: "AbortError" });
});
