import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { inventory } from "../../management/inventory.ts";
import type { BatchRetryRequest, BatchWatchItem, BatchWatchPage } from "../../src/components/management/contracts.ts";
import {
  matchesRetryResult, prepareWatchRetry, retryNoticeKind,
} from "../../src/components/management/prepareWatchRetry.ts";

const parentId = "10000000-0000-4000-8000-000000000001";
const operationId = "20000000-0000-4000-8000-000000000002";
const alpha = {
  id: "alpha", generation: 2, watchId: "30000000-0000-4000-8000-000000000003",
  state: "expired", status: "delayed", lastSequence: 7,
} satisfies BatchRetryRequest["targets"][number];
const beta = {
  id: "beta", generation: 3, watchId: "40000000-0000-4000-8000-000000000004",
  state: "interrupted", status: "never-reported", lastSequence: null,
} satisfies BatchRetryRequest["targets"][number];
const finishedAt = "2026-12-27T00:15:00.000Z";

function parentPages() {
  const before = {
    scopeRevision: "synthetic-scope",
    operationId: parentId,
    startedAt: "2026-12-27T00:00:00.000Z",
    snapshotHash: "a".repeat(64),
    asOf: "2026-12-27T00:16:00.000Z",
    items: [alpha, beta].map(({ id, generation, watchId, state }) => ({
      id, generation, watchId, state, finishedAt, sequence: null,
    })),
    followUp: [
      { id: alpha.id, status: alpha.status, lastReportAt: finishedAt, lastSequence: alpha.lastSequence },
      { id: beta.id, status: beta.status, lastReportAt: null, lastSequence: beta.lastSequence },
    ],
  } satisfies BatchWatchPage;
  const page = { ...structuredClone(before), asOf: "2026-12-27T00:17:00.000Z" };
  return { before, page };
}

const childItems = [
  { id: alpha.id, generation: alpha.generation, watchId: "50000000-0000-4000-8000-000000000005",
    state: "waiting", finishedAt: null, sequence: null },
  { id: beta.id, generation: beta.generation, watchId: "60000000-0000-4000-8000-000000000006",
    state: "received", finishedAt: "2026-12-27T00:17:02.000Z", sequence: 1 },
] as const satisfies readonly BatchWatchItem[];

function childPage(items: readonly BatchWatchItem[] = childItems): BatchWatchPage {
  return {
    scopeRevision: "synthetic-scope",
    operationId,
    startedAt: "2026-12-27T00:17:01.000Z",
    snapshotHash: createHash("sha256").update(JSON.stringify(items.map(({ id, generation }) =>
      [id, generation]))).digest("hex"),
    items,
  };
}

test("prepares exactly the selected targets in parent order and isolates the plan from inputs", () => {
  const { before, page } = parentPages();
  assert.deepEqual(prepareWatchRetry(before, page, [beta.id], operationId), {
    parentId, body: { operationId, snapshotHash: before.snapshotHash, asOf: page.asOf, targets: [beta] },
  });

  const ids = [beta.id, alpha.id];
  const plan = prepareWatchRetry(before, page, ids, operationId);
  const expected = { parentId, body: {
    operationId, snapshotHash: before.snapshotHash, asOf: page.asOf, targets: [alpha, beta],
  } };
  assert.deepEqual(plan, expected);
  ids.splice(0, ids.length, "other");
  before.snapshotHash = "b".repeat(64);
  before.items[0].watchId = childItems[0].watchId;
  page.items[0].generation += 1;
  page.followUp[0].lastSequence = 8;
  page.asOf = "2026-12-27T00:18:00.000Z";
  assert.deepEqual(plan, expected);
});

test("rejects invalid new IDs and missing, changed, or unsupported selection evidence", () => {
  const { before, page } = parentPages();
  const ids = [alpha.id, beta.id];
  for (const id of ["bad", operationId.replace("-4000-", "-3000-"),
    operationId.replace("-8000-", "-7000-"), parentId]) {
    assert.equal(prepareWatchRetry(before, page, ids, id), null, id);
  }
  for (const selection of [[], [alpha.id, alpha.id], [alpha.id, "missing"]]) {
    assert.equal(prepareWatchRetry(before, page, selection, operationId), null, JSON.stringify(selection));
  }
  const ineligible: [string, BatchWatchPage][] = [
    ["regular lookup", { ...page, followUp: undefined }],
    ["build lookup", { ...page, builds: [] }],
    ["attempt lookup", { ...page, attempts: [] }],
    ["different parent", { ...page, operationId }],
    ["changed evidence", { ...page, followUp: [{ ...page.followUp[0], lastSequence: 8 }, page.followUp[1]] }],
  ];
  for (const [label, candidate] of ineligible) {
    assert.equal(prepareWatchRetry(before, candidate, ids, operationId), null, label);
  }
});

test("classifies retry notices with unknown taking priority", () => {
  const cases = [[400, "rejected"], [404, "rejected"], [409, "rejected"],
    [503, "unknown"], [null, "started"]] as const;
  for (const [status, kind] of cases) {
    assert.equal(retryNoticeKind(status, false), kind);
    assert.equal(retryNoticeKind(status, true), "unknown");
  }
});

test("matches only the intended child operation with ordered, distinct new watches", () => {
  const { before, page } = parentPages();
  const plan = prepareWatchRetry(before, page, [beta.id, alpha.id], operationId);
  assert.ok(plan);
  assert.equal(matchesRetryResult(plan, childPage()), true);

  const [left, right] = childItems;
  const mismatches: [string, BatchWatchPage][] = [
    ["parent operation", { ...childPage(), operationId: parentId }],
    ["missing target", childPage([left])],
    ["extra target", childPage([left, right, { ...right, id: "other" }])],
    ["wrong order", childPage([right, left])],
    ["wrong device", childPage([{ ...left, id: "other" }, right])],
    ["wrong generation", childPage([{ ...left, generation: left.generation + 1 }, right])],
    ["parent watch", childPage([{ ...left, watchId: alpha.watchId }, right])],
    ["other selected parent's watch", childPage([{ ...left, watchId: beta.watchId }, right])],
    ["duplicate watch", childPage([left, { ...right, watchId: left.watchId }])],
    ["invalid watch UUID version", childPage([{ ...left, watchId: left.watchId.replace("-4000-", "-3000-") }, right])],
    ["missing watch", childPage([{ ...left, watchId: null }, right])],
    ["busy exclusion", childPage([{ ...left, state: "busy", watchId: null }, right])],
    ["suspended exclusion", childPage([{ ...left, state: "suspended", watchId: null }, right])],
  ];
  for (const [label, result] of mismatches) {
    assert.equal(matchesRetryResult(plan, result), false, label);
  }
});

test("posts the prepared selection to the parent, then recovers a lost response by child GET", async t => {
  const { before, page } = parentPages();
  const plan = prepareWatchRetry(before, page, [beta.id], operationId);
  assert.ok(plan);
  assert.ok(inventory.retryWatchBatch);
  assert.ok(inventory.getWatchBatch);
  const request = { scopeRevision: page.scopeRevision, signal: new AbortController().signal };
  const endpoint = "/api/management/report-watch-batches";
  const expected = childPage([childItems[1]]);
  const unrelated = childPage([{ ...childItems[1], generation: beta.generation + 1 }]);
  const fetch = t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
    if (init.method === "POST") throw new Error("synthetic response loss");
    return Response.json(unrelated);
  });

  const post = await inventory.retryWatchBatch(plan.parentId, plan.body, request);
  assert.deepEqual(post, { ok: false, error: { status: 503, code: "unavailable" } });
  assert.equal(fetch.mock.callCount(), 1);
  const [postUrl, postInit] = fetch.mock.calls[0].arguments;
  assert.equal(postUrl, `${endpoint}/${parentId}/retries`);
  assert.ok(postInit);
  assert.equal(postInit.method, "POST");
  assert.equal(postInit.signal, request.signal);
  assert.equal(new Headers(postInit.headers).get("X-Rete-Scope-Revision"), request.scopeRevision);
  assert.equal(typeof postInit.body, "string");
  assert.deepEqual(JSON.parse(postInit.body as string), {
    operationId, snapshotHash: before.snapshotHash, asOf: page.asOf, targets: [beta],
  });

  const wrong = await inventory.getWatchBatch(plan.body.operationId, request);
  assert.deepEqual(wrong, { ok: true, data: unrelated });
  assert.ok(wrong.ok);
  assert.equal(matchesRetryResult(plan, wrong.data), false);

  fetch.mock.mockImplementation(async () => Response.json(expected));
  const recovered = await inventory.getWatchBatch(plan.body.operationId, request);
  assert.deepEqual(recovered, { ok: true, data: expected });
  assert.ok(recovered.ok);
  assert.equal(matchesRetryResult(plan, recovered.data), true);
  assert.deepEqual(fetch.mock.calls.map(({ arguments: [url, init] }) => [url, init?.method]), [
    [`${endpoint}/${parentId}/retries`, "POST"],
    [`${endpoint}/${operationId}`, "GET"],
    [`${endpoint}/${operationId}`, "GET"],
  ]);
});
