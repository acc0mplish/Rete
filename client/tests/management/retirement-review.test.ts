import assert from "node:assert/strict";
import { test } from "node:test";
import { reviewRetirement } from "../../management/retirementReview.ts";
import type { AssetLookup } from "../../src/components/management/contracts.ts";

const asOf = "2026-12-30T00:00:00.000Z";
const future = "2026-12-30T00:00:00.001Z";
const siteId = "fixture-site";
const generation = 2;
const active = {
  id: "fixture-device", scopeRevision: "fixture-scope", asOf,
  record: {
    kind: "active", siteId, generation, name: "Synthetic installation", event: "replaced",
    recordedAt: asOf, lastReportAt: null, suspended: true, collectionOutage: true,
  },
} satisfies AssetLookup;
const retired = {
  ...active, record: { kind: "retired", siteId, generation, retiredAt: asOf },
} satisfies AssetLookup;
const unknown = { kind: "unknown" };

function event(revision: number, action: string, state: string, kind = "operator-attestation") {
  return {
    revision, action, state, operationId: `00000000-0000-4000-8000-00000000000${revision}`,
    proof: { kind, reference: `10000000-0000-4000-8000-00000000000${revision}` },
  };
}

const history = [
  event(5, "retire", "retired"),
  event(4, "record-removal", "removed", "removal-attestation"),
  event(3, "request-physical-check", "awaiting-physical-check"),
  event(2, "mark-lost", "lost"),
  event(1, "pause", "paused"),
];
const fixture = {
  id: active.id, scopeRevision: active.scopeRevision, siteId, generation, asOf, events: history,
};

test("uses only an actual in-snapshot retirement from the scoped lookup", () => {
  assert.deepEqual(reviewRetirement(retired, null), { kind: "registry", retiredAt: asOf });
  assert.deepEqual(reviewRetirement(retired, 1), unknown);
  assert.deepEqual(reviewRetirement({ ...retired, record: { ...retired.record, retiredAt: future } }, 2), unknown);
  const extended = { ...retired.record, state: "lost" };
  assert.deepEqual(reviewRetirement({ ...retired, record: extended }, 2), unknown);
  assert.deepEqual(reviewRetirement(active, 2), unknown);
  assert.deepEqual(reviewRetirement({ ...active, record: null }, 2, fixture), unknown);
  const embedded = { ...active, lifecycle: fixture };
  assert.deepEqual(reviewRetirement(embedded, 2), unknown);
});

test("distinguishes the synthetic journal states without returning operation or proof IDs", () => {
  assert.deepEqual(reviewRetirement(active, 2, fixture), {
    kind: "fixture", entries: history.map(({ state, revision }) => ({ state, revision })),
  });
  assert.deepEqual(reviewRetirement(active, 2, { ...fixture, events: history.slice(2) }), {
    kind: "fixture", entries: history.slice(2).map(({ state, revision }) => ({ state, revision })),
  });
});

test("excludes an unbound or invalid fixture journal as a whole", () => {
  for (const change of [
    { id: "other-device" }, { siteId: "other-site" }, { scopeRevision: "old-scope" },
    { generation: 1 }, { asOf: future }, { events: [] }, { events: history.slice(0, -1) },
    { events: [history[1], history[0], ...history.slice(2)] },
    { events: [{ ...history[0], state: "lost" }, ...history.slice(1)] },
    { events: [{ ...history[0], operationId: history[1].operationId }, ...history.slice(1)] },
    { events: [{ ...history[0], proof: history[1].proof }, ...history.slice(1)] },
    { events: [{ ...history[0], proof: { ...history[0].proof, reference: history[4].proof.reference } },
      ...history.slice(1)] },
    { events: [{ ...history[0], proof: { ...history[0].proof, reference: "invalid" } }, ...history.slice(1)] },
    { events: [event(1, "retire", "retired")] },
  ]) {
    assert.deepEqual(reviewRetirement(active, 2, { ...fixture, ...change }), unknown);
  }
  assert.deepEqual(reviewRetirement(active, 1, fixture), unknown);
});
