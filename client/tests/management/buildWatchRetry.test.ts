import assert from "node:assert/strict";
import { test } from "node:test";
import { buildWatchRetry } from "../../src/components/management/buildWatchRetry.ts";
import type { BatchRetryRequest, BatchWatchPage } from "../../src/components/management/contracts.ts";

const operationId = "bd1e5e46-de7c-4365-8801-2617b68414c2";
const alpha = {
  id: "alpha", generation: 2, watchId: "b2c60ceb-6123-48e8-b7f2-fdb7decc88c0",
  state: "expired", status: "delayed", lastSequence: 10,
} satisfies BatchRetryRequest["targets"][number];
const beta = {
  id: "beta", generation: 3, watchId: "3feacb85-a262-462c-9c03-131d72956968",
  state: "cancelled", status: "never-reported", lastSequence: null,
} satisfies BatchRetryRequest["targets"][number];
const finishedAt = "2026-12-27T00:15:00.000Z";
const before = {
  scopeRevision: "scope-1",
  operationId: "d837fafd-7638-4893-a141-28a57b518275",
  startedAt: "2026-12-27T00:00:00.000Z",
  snapshotHash: "a".repeat(64),
  asOf: "2026-12-27T01:00:00.000Z",
  items: [alpha, beta].map(({ id, generation, watchId, state }) => ({
    id, generation, watchId, state, finishedAt, sequence: null,
  })),
  followUp: [
    { id: alpha.id, status: alpha.status, lastReportAt: finishedAt, lastSequence: alpha.lastSequence },
    { id: beta.id, status: beta.status, lastReportAt: null, lastSequence: beta.lastSequence },
  ],
} satisfies BatchWatchPage;
const page = { ...before, asOf: "2026-12-27T01:01:00.000Z" };

test("builds the exact retry body for a valid subset using current evidence time", () => {
  assert.deepEqual(buildWatchRetry(before, page, [alpha.id], operationId), {
    operationId, snapshotHash: before.snapshotHash, asOf: page.asOf, targets: [alpha],
  });
});

test("emits targets in parent order when selected IDs are reversed", () => {
  assert.deepEqual(buildWatchRetry(before, page, [beta.id, alpha.id], operationId), {
    operationId, snapshotHash: before.snapshotHash, asOf: page.asOf, targets: [alpha, beta],
  });
});

test("rejects the whole selection when one target's evidence changed", () => {
  const changed = {
    ...page,
    followUp: [{ ...before.followUp[0], status: "long-unreported" }, before.followUp[1]],
  } satisfies BatchWatchPage;
  assert.equal(buildWatchRetry(before, changed, [beta.id, alpha.id], operationId), null);
});

test("rejects current evidence from a different parent operation", () => {
  const otherParent = { ...page, operationId: "461dcc9d-e3f4-4933-9797-cda5eef90bac" };
  assert.equal(buildWatchRetry(before, otherParent, [alpha.id], operationId), null);
});

test("rejects evidence older than the original comparison page", () => {
  const older = { ...page, asOf: "2026-12-27T00:59:59.999Z" };
  assert.equal(buildWatchRetry(before, older, [alpha.id], operationId), null);
});
