import assert from "node:assert/strict";
import { test } from "node:test";
import { batchImpact } from "../../src/components/management/batchTriage.ts";
import type { BatchDeviceDetail, BatchWatchItem, BatchWatchPage } from "../../src/components/management/contracts.ts";

type Pair = readonly [BatchWatchItem["state"], BatchDeviceDetail["status"]];

const pairs: readonly Pair[] = [
  ["received", "outage"],
  ["busy", "never-reported"],
  ["received", "normal"],
  ["expired", "outage"],
  ["received", "long-unreported"],
];
const targets = [...pairs, ...pairs, ...pairs, ...pairs.slice(0, 3), ...pairs.slice(0, 2)];
const startedAt = "2026-12-27T00:00:00.000Z";
const asOf = "2026-12-27T00:15:00.000Z";
const ordinary: BatchWatchPage = {
  operationId: "d837fafd-7638-4893-a141-28a57b518275",
  scopeRevision: "scope-1",
  startedAt,
  snapshotHash: "a".repeat(64),
  items: targets.map(([state], index) => ({
    id: `device-${index + 1}`,
    generation: 1,
    state,
    watchId: state === "busy" ? null : `00000000-0000-4000-8000-${String(index + 1).padStart(12, "0")}`,
    finishedAt: state === "busy" ? null : asOf,
    sequence: state === "received" ? 1 : null,
  })),
};
const followUp: NonNullable<BatchWatchPage["followUp"]> = targets.map(([, status], index) => ({
  id: ordinary.items[index].id,
  status,
  lastReportAt: status === "normal" ? asOf : status === "long-unreported" ? "2026-12-20T00:00:00.000Z" : null,
  lastSequence: status === "normal" || status === "long-unreported" ? 1 : null,
}));
const page: BatchWatchPage = { ...ordinary, asOf, followUp };
const expected = [
  { state: "received", status: "outage", count: 5 },
  { state: "busy", status: "never-reported", count: 5 },
  { state: "received", status: "normal", count: 4 },
  { state: "expired", status: "outage", count: 3 },
  { state: "received", status: "long-unreported", count: 3 },
];

test("batch impact groups all 20 devices by both states in first-seen order without mutating the page", () => {
  const input = structuredClone(page);
  const snapshot = structuredClone(input);
  const impact = batchImpact(input);
  assert.ok(impact);
  assert.deepEqual(impact, expected);
  assert.equal(impact.reduce((total, { count }) => total + count, 0), 20);
  assert.deepEqual(input, snapshot);
});

test("batch impact supports build and version follow-up views", () => {
  const builds = ordinary.items.map(({ id }) => ({ id, build: null }));
  const versions = ordinary.items.map(({ id }) => ({ id, baselineSequence: null, baseline: null, latest: null }));
  assert.deepEqual(batchImpact({ ...page, builds }), expected);
  assert.deepEqual(batchImpact({ ...page, versions }), expected);
});

test("batch impact requires follow-up evidence in ordinary and attempt views", () => {
  const attempts = ordinary.items.map(({ id, watchId }) => ({ id, watchId, attempts: [] }));
  assert.equal(batchImpact(ordinary), null);
  assert.equal(batchImpact({ ...ordinary, asOf, attempts }), null);
});

test("batch impact rejects incomplete, duplicate, or out-of-order follow-up evidence", () => {
  const [first, second, ...remaining] = followUp;
  const invalidPages: Record<string, BatchWatchPage> = {
    "missing timestamp": { ...ordinary, followUp },
    "incomplete follow-up": { ...page, followUp: followUp.slice(1) },
    "duplicate device in matching rows": {
      ...page,
      items: [ordinary.items[0], ordinary.items[0], ...ordinary.items.slice(2)],
      followUp: [first, first, ...remaining],
    },
    "out-of-order follow-up": { ...page, followUp: [second, first, ...remaining] },
    "unrecognized current status": {
      ...page,
      followUp: [{ ...first, status: "unknown" as BatchDeviceDetail["status"] }, second, ...remaining],
    },
  };

  for (const [reason, invalidPage] of Object.entries(invalidPages)) {
    assert.equal(batchImpact(invalidPage), null, reason);
  }
});
