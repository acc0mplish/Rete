import assert from "node:assert/strict";
import { test } from "node:test";
import {
  projectIncidentDelivery,
  type IncidentDeliveryInput,
  type IncidentRead,
  type IncidentSource,
} from "../../management/incidentDelivery.ts";

const openedAt = Date.UTC(2026, 11, 30);
const incident = {
  id: "case_1", source: "collector", state: "open", assignee: "private-account",
  openedAt, attempts: [
    { route: "fallback", attempt: 1, at: openedAt + 60_000, status: "unknown" },
    { route: "primary", attempt: 2, at: openedAt + 30_000, status: "pending" },
    { route: "primary", attempt: 1, at: openedAt, status: "failed" },
  ],
} as const satisfies IncidentRead;
const input = {
  authorityKey: "session-a", incidentId: incident.id,
  read: { authorityKey: "session-a", incident },
} satisfies IncidentDeliveryInput;

test("projects only visible delivery fields and orders route history", () => {
  const dto = {
    ...incident, deviceId: "private-device", site: "private-site",
    attempts: incident.attempts.map(attempt => ({ ...attempt, destination: "private-recipient" })),
  };
  const model = projectIncidentDelivery({ ...input, read: { ...input.read, incident: dto } });
  assert.deepEqual(model, {
    source: "collector", state: "open", assigned: true, openedAt,
    current: incident.attempts[0],
    routes: { primary: [incident.attempts[2], incident.attempts[1]], fallback: [incident.attempts[0]] },
  });
  assert.doesNotMatch(JSON.stringify(model), /private-|session-a|case_1/);
});

test("clears on denial, loss of the read, identity change, and incident change", () => {
  assert.equal(projectIncidentDelivery({ ...input, authorityKey: null }), null);
  assert.equal(projectIncidentDelivery({ ...input, authorityKey: "session-b" }), null);
  assert.equal(projectIncidentDelivery({ ...input, incidentId: "case_2" }), null);
  assert.equal(projectIncidentDelivery({ ...input, read: null }), null);
});

test("keeps all six causes and preserves status with empty delivery history", () => {
  const sources: IncidentSource[] = ["api", "database", "worker", "collector", "relay", "device"];
  for (const source of sources) {
    const dto = { ...incident, source, state: "resolved", assignee: null, attempts: [] } as const;
    assert.deepEqual(projectIncidentDelivery({ ...input, read: { ...input.read, incident: dto } }), {
      source, state: "resolved", assigned: false, openedAt,
      current: null, routes: { primary: [], fallback: [] },
    });
  }
});

test("uses persisted order when fallback and retry share a timestamp", () => {
  const attempts = [
    incident.attempts[2],
    { route: "fallback", attempt: 1, at: openedAt + 60_000, status: "delivered" },
    { route: "primary", attempt: 2, at: openedAt + 60_000, status: "failed" },
  ] as const;
  const dto = { ...incident, state: "acknowledged", attempts } as const;
  const model = projectIncidentDelivery({ ...input, read: { ...input.read, incident: dto } });
  assert.equal(model?.state, "acknowledged");
  assert.deepEqual(model?.current, attempts[2]);
  assert.deepEqual(model?.routes.fallback, [attempts[1]]);
});

test("rejects invalid timestamps, ambiguous duplicate attempts, and invalid IDs", () => {
  const entry = incident.attempts[0];
  for (const attempts of [
    [entry, entry], [{ ...entry, attempt: 0 }], [{ ...entry, at: NaN }],
    [{ ...entry, at: openedAt - 1 }], [{ ...entry, at: 9e15 }],
  ]) {
    assert.equal(projectIncidentDelivery({
      ...input, read: { ...input.read, incident: { ...incident, attempts } },
    }), null);
  }
  for (const id of ["", "case.1", "case_1\n", "a".repeat(65)]) {
    assert.equal(projectIncidentDelivery({
      ...input, incidentId: id, read: { ...input.read, incident: { ...incident, id } },
    }), null);
  }
});
