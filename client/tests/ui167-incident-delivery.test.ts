import assert from "node:assert/strict";
import { test } from "node:test";
import {
  projectIncidentDeliveries,
  projectIncidentDelivery,
  type AuthorizedIncidentRead,
  type IncidentDeliveryObservation,
  type IncidentRead,
} from "../management/incidentDelivery.ts";
import { currentSoftwareDetail, softwareQuery, type SoftwareDetail } from "../management/softwareInventory.ts";

const openedAt = Date.UTC(2026, 11, 30);

function observed(incident: IncidentRead, authorityKey = "session-a"): AuthorizedIncidentRead {
  return { authorityKey, incident };
}

const resolved = {
  id: "case_first", source: "device", state: "resolved", assignee: "actor-1", openedAt,
  attempts: [
    { route: "fallback", attempt: 1, at: openedAt + 60_000, status: "delivered" },
    { route: "primary", attempt: 1, at: openedAt, status: "failed" },
    { route: "primary", attempt: 2, at: openedAt + 30_000, status: "delivered" },
  ],
  recovery: { kind: "device-streak", checkedAt: openedAt + 90_000 },
} as const satisfies IncidentRead;

const recurrence = {
  id: "case_recurrence", source: "device", state: "open", assignee: "actor-2", openedAt: openedAt + 120_000,
  attempts: [{ route: "primary", attempt: 1, at: openedAt + 120_000, status: "pending" }],
} as const satisfies IncidentRead;

test("keeps recovery, delivery routes and a recurrence separate per incident", () => {
  const observations: readonly IncidentDeliveryObservation[] = [
    { incidentId: resolved.id, read: observed(resolved) },
    { incidentId: recurrence.id, read: observed(recurrence) },
  ];
  const visible = projectIncidentDeliveries("session-a", observations);
  assert.equal(visible.length, 2);
  const [first, second] = visible;
  assert.equal(first.incidentId, resolved.id);
  assert.equal(first.state, "resolved");
  assert.deepEqual(first.recovery, resolved.recovery);
  assert.deepEqual(first.current, resolved.attempts[0]);
  assert.deepEqual(first.routes.primary, [resolved.attempts[1], resolved.attempts[2]]);
  assert.deepEqual(first.routes.fallback, [resolved.attempts[0]]);
  assert.equal(second.incidentId, recurrence.id);
  assert.equal(second.state, "open");
  assert.equal(Object.hasOwn(second, "recovery"), false);
  assert.deepEqual(second.current, recurrence.attempts[0]);
  assert.deepEqual(second.routes.primary, recurrence.attempts);
  assert.deepEqual(second.routes.fallback, []);
});

test("omits duplicate observations and reads bound to another incident or authority", () => {
  const observations: readonly IncidentDeliveryObservation[] = [
    { incidentId: resolved.id, read: observed(resolved) },
    { incidentId: resolved.id, read: observed({ ...recurrence, id: resolved.id }) },
    { incidentId: recurrence.id, read: observed({ ...recurrence, id: "case_other" }) },
    { incidentId: "case_missing", read: null },
    { incidentId: "case_retry", read: observed({ ...recurrence, id: "case_retry" }) },
  ];
  const visible = projectIncidentDeliveries("session-a", observations);
  assert.deepEqual(visible.map(item => item.incidentId), ["case_retry"]);
  assert.deepEqual(projectIncidentDeliveries("session-b", observations), []);
  assert.deepEqual(projectIncidentDeliveries(null, observations), []);
});

test("rejects unknown duplicate attempts within one route before display", () => {
  const duplicate = {
    ...recurrence,
    attempts: [
      { route: "primary", attempt: 1, at: openedAt + 120_000, status: "failed" },
      { route: "primary", attempt: 1, at: openedAt + 150_000, status: "delivered" },
    ],
  } as const satisfies IncidentRead;
  assert.equal(projectIncidentDelivery({
    authorityKey: "session-a", incidentId: duplicate.id, read: observed(duplicate),
  }), null);
  assert.deepEqual(projectIncidentDeliveries("session-a", [
    { incidentId: duplicate.id, read: observed(duplicate) },
  ]), []);
});

test("software detail is cleared on scope loss and separates unreported from collected rows", () => {
  const deviceId = "test-device";
  const reported: SoftwareDetail = {
    deviceId, status: "reported",
    snapshot: {
      deviceId, generation: 1, observedAt: 100, software: [], os: "linux", arch: "arm64",
      memoryBand: "8-to-16-gib",
    },
  };
  const unreported: SoftwareDetail = { deviceId, status: "unreported", snapshot: null };
  assert.equal(currentSoftwareDetail({ scopeRevision: 2, row: reported }, 2, deviceId), reported);
  assert.equal(currentSoftwareDetail({ scopeRevision: 2, row: reported }, 3, deviceId), null);
  assert.equal(currentSoftwareDetail({ scopeRevision: 2, row: reported }, 2, "test-other"), null);
  assert.equal(currentSoftwareDetail({ scopeRevision: 2, row: unreported }, 2, deviceId), unreported);
  assert.equal(currentSoftwareDetail({
    scopeRevision: 2, row: { ...unreported, snapshot: reported.snapshot },
  }, 2, deviceId), null);
  assert.equal(softwareQuery("live-editor", "1"), null);
});
