import assert from "node:assert/strict";
import { test } from "node:test";
import { canRecheck, compareRecheck } from "../../src/components/management/batchRecheck.ts";
import type { BatchWatchItem, BatchWatchPage } from "../../src/components/management/contracts.ts";

type FollowUpRow = NonNullable<BatchWatchPage["followUp"]>[number];

const startedAt = "2026-12-27T00:00:00.000Z";
const finishedAt = "2026-12-27T00:15:00.000Z";
const nextReportAt = "2026-12-27T00:15:00.001Z";
const asOf = "2026-12-27T01:00:00.000Z";
const item: BatchWatchItem = {
  id: "alpha", generation: 1, state: "expired", watchId: "watch-alpha", finishedAt, sequence: null,
};
const row: FollowUpRow = {
  id: item.id, status: "delayed", lastReportAt: finishedAt, lastSequence: 10,
};
const beta = { ...item, id: "beta", watchId: "watch-beta" };
const gamma = { ...item, id: "gamma", watchId: "watch-gamma", state: "received", sequence: 12 } as const;
const before = {
  scopeRevision: "scope-1",
  operationId: "d837fafd-7638-4893-a141-28a57b518275",
  startedAt,
  snapshotHash: "a".repeat(64),
  asOf,
  items: [item, beta, gamma],
  followUp: [row, { ...row, id: beta.id }, { ...row, id: gamma.id, status: "normal", lastSequence: 12 }],
} satisfies BatchWatchPage;
const after: BatchWatchPage = { ...before, asOf: "2026-12-27T01:01:00.000Z" };

test("only eligible original states and current report states offer a recheck choice", () => {
  for (const state of ["expired", "interrupted", "cancelled"] as const) {
    for (const status of ["delayed", "long-unreported", "never-reported"] as const) {
      const evidence = status === "never-reported"
        ? { ...row, status, lastReportAt: null, lastSequence: null }
        : { ...row, status };
      assert.equal(canRecheck({ ...item, state }, evidence), true, state + "/" + status);
    }
  }
  for (const state of ["waiting", "received", "suspended", "busy"] as const) {
    assert.equal(canRecheck({ ...item, state }, row), false, state);
  }
  for (const status of ["normal", "pending", "suspended", "outage"] as const) {
    assert.equal(canRecheck(item, { ...row, status }), false, status);
  }
  assert.equal(canRecheck(item, undefined), false);
  assert.equal(canRecheck(item, { ...row, id: beta.id }), false);
});

test("eligibility includes the exact finish time and rejects reports one millisecond later", () => {
  assert.equal(canRecheck(item, { ...row, lastReportAt: startedAt }), true);
  assert.equal(canRecheck(item, row), true);
  assert.equal(canRecheck(item, { ...row, lastReportAt: nextReportAt }), false);
});

test("comparison independently detects each changed evidence field", () => {
  const itemChanges = [
    ["state", { state: "interrupted" }],
    ["finishedAt", { finishedAt: startedAt }],
    ["sequence", { sequence: 11 }],
  ] as const satisfies readonly (readonly [string, Partial<BatchWatchItem>])[];
  const rowChanges = [
    ["status", { status: "suspended" }],
    ["lastReportAt", { lastReportAt: nextReportAt }],
    ["lastSequence", { lastSequence: 11 }],
  ] as const satisfies readonly (readonly [string, Partial<FollowUpRow>])[];
  for (const [field, change] of itemChanges) {
    const updated = { ...after, items: [{ ...item, ...change }, beta, gamma] };
    assert.deepEqual(compareRecheck(before, updated, [item.id]), [
      { id: item.id, changed: true, beforeStatus: "delayed", afterStatus: "delayed", fields: [field] },
    ], field);
  }
  for (const [field, change] of rowChanges) {
    const latestRow = { ...row, ...change };
    const updated = { ...after, followUp: [latestRow, ...before.followUp.slice(1)] };
    assert.deepEqual(compareRecheck(before, updated, [item.id]), [
      { id: item.id, changed: true, beforeStatus: "delayed", afterStatus: latestRow.status, fields: [field] },
    ], field);
  }
});

test("comparison lists all changed fields in contract order without mutating either page or selection", () => {
  const original = structuredClone(before);
  const updated: BatchWatchPage = {
    ...structuredClone(after),
    items: [{ ...item, sequence: 11, finishedAt: startedAt, state: "interrupted" }, { ...beta }, { ...gamma }],
    followUp: [
      { ...row, lastSequence: 11, lastReportAt: nextReportAt, status: "outage" },
      ...structuredClone(before.followUp.slice(1)),
    ],
  };
  const ids = [beta.id, item.id];
  const snapshot = structuredClone({ original, updated, ids });

  assert.deepEqual(compareRecheck(original, updated, ids), [
    { id: beta.id, changed: false, beforeStatus: "delayed", afterStatus: "delayed", fields: [] },
    {
      id: item.id,
      changed: true,
      beforeStatus: "delayed",
      afterStatus: "outage",
      fields: ["state", "finishedAt", "sequence", "status", "lastReportAt", "lastSequence"],
    },
  ]);
  assert.deepEqual({ original, updated, ids }, snapshot);
});

test("comparison keeps selection order, omits unselected changes, and allows equal asOf", () => {
  const updated: BatchWatchPage = {
    ...before,
    followUp: [
      { ...row, status: "normal", lastReportAt: nextReportAt, lastSequence: 11 },
      before.followUp[1],
      { ...before.followUp[2], status: "suspended" },
    ],
  };
  assert.deepEqual(compareRecheck(before, updated, [beta.id, item.id]), [
    { id: beta.id, changed: false, beforeStatus: "delayed", afterStatus: "delayed", fields: [] },
    {
      id: item.id,
      changed: true,
      beforeStatus: "delayed",
      afterStatus: "normal",
      fields: ["status", "lastReportAt", "lastSequence"],
    },
  ]);
  assert.deepEqual(compareRecheck(before, after, [item.id]), [
    { id: item.id, changed: false, beforeStatus: "delayed", afterStatus: "delayed", fields: [] },
  ]);
});

test("both pages reject misordered, missing, or duplicate unselected follow-up rows", () => {
  const [selected, second, third] = before.followUp;
  const malformedRows = {
    misordered: [selected, third, second],
    missing: [selected, second],
    duplicate: [selected, second, second],
  };
  for (const [reason, followUp] of Object.entries(malformedRows)) {
    assert.equal(compareRecheck({ ...before, followUp }, after, [item.id]), null, `before: ${reason}`);
    assert.equal(compareRecheck(before, { ...after, followUp }, [item.id]), null, `after: ${reason}`);
  }
});

test("comparison rejects empty, duplicate, unknown, and ineligible original selections", () => {
  for (const ids of [[], [item.id, item.id], [item.id, "unknown"], [item.id, gamma.id]]) {
    assert.equal(compareRecheck(before, after, ids), null, JSON.stringify(ids));
  }
});

test("comparison rejects changes to the original batch or any target's identity", () => {
  const changes: Record<string, Partial<BatchWatchPage>> = {
    operation: { operationId: "bd1e5e46-de7c-4365-8801-2617b68414c2" },
    start: { startedAt: "2026-12-26T23:59:59.999Z" },
    snapshot: { snapshotHash: "b".repeat(64) },
    scope: { scopeRevision: "scope-2" },
    time: { asOf: "2026-12-27T00:59:59.999Z" },
    order: { items: [item, gamma, beta], followUp: [row, before.followUp[2], before.followUp[1]] },
    count: { items: [item, beta], followUp: before.followUp.slice(0, 2) },
    id: {
      items: [item, beta, { ...gamma, id: "other" }],
      followUp: [row, before.followUp[1], { ...before.followUp[2], id: "other" }],
    },
    generation: { items: [item, beta, { ...gamma, generation: 2 }] },
    watch: { items: [item, beta, { ...gamma, watchId: "watch-replaced" }] },
  };
  for (const [reason, change] of Object.entries(changes)) {
    assert.equal(compareRecheck(before, { ...after, ...change }, [item.id]), null, reason);
  }
});

test("comparison requires ordinary follow-up pages on both sides", () => {
  const { followUp, asOf, ...plain } = before;
  const builds = before.items.map(({ id }) => ({ id, build: null }));
  const attempts = before.items.map(({ id, watchId }) => ({ id, watchId, attempts: [] }));
  for (const page of [plain, { ...plain, asOf, attempts }, { ...plain, asOf, followUp, builds }]) {
    assert.equal(compareRecheck(page, after, [item.id]), null);
    assert.equal(compareRecheck(before, page, [item.id]), null);
  }
});
