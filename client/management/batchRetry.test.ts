import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import type { BatchRetryRequest } from "../src/components/management/contracts.ts";
import { inventory } from "./inventory.ts";

const retry = inventory.retryWatchBatch!;
const parent = "10000000-0000-4000-8000-000000000001";
const operationId = "20000000-0000-4000-8000-000000000002";
const asOf = "2026-12-27T00:15:00.000Z";
const request = { scopeRevision: "synthetic-scope" };
const first = {
  id: "pc1", generation: 1, watchId: "30000000-0000-4000-8000-000000000003",
  state: "expired", status: "never-reported", lastSequence: null,
} as const;
const second = {
  id: "pc2", generation: 2, watchId: "40000000-0000-4000-8000-000000000004",
  state: "interrupted", status: "delayed", lastSequence: 7,
} as const;
const command = {
  operationId, snapshotHash: "a".repeat(64), asOf, targets: [first, second],
} satisfies BatchRetryRequest;
const invalid = { ok: false, error: { status: 400, code: "invalid-watch-batch" } };
const unavailable = { ok: false, error: { status: 503, code: "unavailable" } };
const forbidden = { ok: false, error: { status: 403, code: "forbidden" } };

const children = [first, second].map(({ id, generation }, index) => ({
  id, generation, watchId: `50000000-0000-4000-8000-00000000000${index}`,
  state: "waiting", finishedAt: null, sequence: null,
}));

function page(items: readonly { id: string; generation: number; watchId: string | null; state: string;
  finishedAt: string | null; sequence: number | null }[] = children) {
  const snapshotHash = createHash("sha256").update(JSON.stringify(
    items.map(({ id, generation }) => [id, generation]),
  )).digest("hex");
  return { ...request, operationId, startedAt: asOf, snapshotHash, items };
}

test("retry sends exact scoped POST and accepts a terminal replay", async t => {
  const data = page([{ ...children[0], state: "received", finishedAt: "2026-12-27T00:15:01.000Z", sequence: 1 },
    children[1]]);
  const signal = new AbortController().signal;
  const input = structuredClone(command);
  const fetch = t.mock.method(globalThis, "fetch", async (_url: string, _init: RequestInit) => {
    input.targets.reverse();
    return Response.json(data);
  });
  assert.deepEqual(await retry(parent, input, { ...request, signal }), { ok: true, data });

  assert.equal(fetch.mock.callCount(), 1);
  const [url, options] = fetch.mock.calls[0].arguments;
  assert.equal(url, `/api/management/report-watch-batches/${parent}/retries`);
  assert.ok(options);
  assert.equal(options.method, "POST");
  assert.equal(options.referrerPolicy, "strict-origin");
  assert.equal(options.signal, signal);
  assert.equal(options.credentials, "same-origin");
  assert.equal(options.cache, "no-store");
  assert.equal(options.redirect, "error");
  assert.equal(options.mode, "same-origin");
  assert.deepEqual(JSON.parse(options.body as string), command);
  assert.deepEqual(Object.fromEntries(new Headers(options.headers)), {
    accept: "application/json",
    "content-type": "application/json",
    "x-rete-scope-revision": request.scopeRevision,
  });
});

test("retry rejects malformed parent IDs and exact command shapes before fetch", async t => {
  const fetch = t.mock.method(globalThis, "fetch", async () => Response.json(page()));
  for (const id of ["../bad", parent.replace("-4000-", "-3000-"), operationId]) {
    assert.deepEqual(await retry(id, command, request), invalid, id);
  }

  const oversized = Array.from({ length: 101 }, (_, index) => ({
    ...first, id: `pc${index}`, watchId: `60000000-0000-4000-8000-${String(index).padStart(12, "0")}`,
  }));
  const invalidBodies: [string, unknown][] = [
    ["null body", null],
    ["extra body key", { ...command, parentOperationId: parent }],
    ["invalid operation ID", { ...command, operationId: "bad" }],
    ["uppercase hash", { ...command, snapshotHash: "A".repeat(64) }],
    ["short hash", { ...command, snapshotHash: "a".repeat(63) }],
    ["missing milliseconds", { ...command, asOf: "2026-12-27T00:15:00Z" }],
    ["invalid date", { ...command, asOf: "2026-02-30T00:15:00.000Z" }],
    ["empty selection", { ...command, targets: [] }],
    ["oversized selection", { ...command, targets: oversized }],
    ["sparse selection", { ...command, targets: Array(1) }],
    ["duplicate device", { ...command, targets: [first, { ...second, id: first.id }] }],
  ];
  const invalidTargets: [string, unknown][] = [
    ["extra target key", { ...first, sequence: null }],
    ["undefined sequence", { ...first, lastSequence: undefined }],
    ["unsafe device ID", { ...first, id: "pc/1" }],
    ["zero generation", { ...first, generation: 0 }],
    ["unsafe generation", { ...first, generation: Number.MAX_SAFE_INTEGER + 1 }],
    ["invalid watch ID", { ...first, watchId: "bad" }],
    ["ineligible state", { ...first, state: "received" }],
    ["ineligible status", { ...first, status: "normal" }],
    ["never-reported with sequence", { ...first, lastSequence: 1 }],
    ["delayed without sequence", { ...second, lastSequence: null }],
    ["zero sequence", { ...second, lastSequence: 0 }],
    ["unsafe sequence", { ...second, lastSequence: Number.MAX_SAFE_INTEGER + 1 }],
  ];
  for (const [label, target] of invalidTargets) {
    invalidBodies.push([label, { ...command, targets: [target] }]);
  }
  for (const [label, body] of invalidBodies) {
    assert.deepEqual(await retry(parent, body as BatchRetryRequest, request), invalid, label);
  }
  assert.equal(fetch.mock.callCount(), 0);
});

test("retry rejects tampered child pages even when the returned target hash matches", async t => {
  let data: unknown;
  t.mock.method(globalThis, "fetch", async () => Response.json(data));
  const [left, right] = children;
  const tampered: [string, unknown][] = [
    ["parent operation ID", { ...page(), operationId: parent }],
    ["wrong hash", { ...page(), snapshotHash: command.snapshotHash }],
    ["extra response key", { ...page(), asOf }],
    ["missing child", page([left])],
    ["reordered children", page([right, left])],
    ["wrong device", page([{ ...left, id: "different" }, right])],
    ["wrong generation", page([{ ...left, generation: left.generation + 1 }, right])],
    ["parent watch reuse", page([{ ...left, watchId: first.watchId }, right])],
    ["cross-target parent watch reuse", page([{ ...left, watchId: second.watchId }, right])],
    ["duplicated child watch", page([left, { ...right, watchId: left.watchId }])],
    ["excluded child", page([{ ...left, state: "busy", watchId: null }, right])],
  ];
  for (const [label, response] of tampered) {
    data = response;
    assert.deepEqual(await retry(parent, command, request), unavailable, label);
  }
  data = { ...page(), scopeRevision: "different-scope" };
  assert.deepEqual(await retry(parent, command, request), forbidden);
});

test("retry maps API errors and never resends after fetch failure", async t => {
  let response: Response | undefined;
  const fetch = t.mock.method(globalThis, "fetch", async () => {
    if (!response) throw new Error("response lost");
    return response;
  });
  assert.deepEqual(await retry(parent, command, request), unavailable);
  assert.equal(fetch.mock.callCount(), 1);
  for (const [status, code] of [
    [400, "invalid-watch-batch"], [409, "stale-watch-batch"], [404, "not-found"], [503, "unavailable"],
  ] as const) {
    response = Response.json({ code }, { status });
    assert.deepEqual(await retry(parent, command, request), { ok: false, error: { status, code } });
  }
  response = Response.json({ code: "unexpected" }, { status: 409 });
  assert.deepEqual(await retry(parent, command, request), unavailable);
});

test("retry honors abort before fetch and during decoding while HTTP auth errors take priority", async t => {
  let controller = new AbortController();
  const reason = new Error("synthetic cancellation");
  let status = 200;
  const fetch = t.mock.method(globalThis, "fetch", async () => {
    const response = Response.json(page(), { status });
    if (status === 200) {
      t.mock.method(response, "json", async () => {
        controller.abort(reason);
        return page();
      });
    } else {
      controller.abort(reason);
    }
    return response;
  });
  const run = () => retry(parent, command, { ...request, signal: controller.signal });

  controller.abort(reason);
  await assert.rejects(run, error => error === reason);
  assert.equal(fetch.mock.callCount(), 0);

  controller = new AbortController();
  await assert.rejects(run, error => error === reason);
  assert.equal(fetch.mock.callCount(), 1);

  for (const [authStatus, code] of [[401, "unauthenticated"], [403, "forbidden"]] as const) {
    controller = new AbortController();
    status = authStatus;
    assert.deepEqual(await run(), { ok: false, error: { status, code } });
  }
});
