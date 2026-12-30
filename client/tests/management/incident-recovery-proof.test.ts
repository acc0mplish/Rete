import assert from "node:assert/strict";
import { test } from "node:test";
import {
  projectIncidentDelivery,
  type IncidentDeliveryInput,
  type IncidentRead,
  type IncidentRecovery,
} from "../../management/incidentDelivery.ts";

const openedAt = Date.UTC(2026, 11, 30);
const incident = {
  id: "case_1", source: "device", state: "resolved", assignee: "private-account",
  openedAt, attempts: [
    { route: "primary", attempt: 1, at: openedAt, status: "failed" },
    { route: "fallback", attempt: 1, at: openedAt + 1000, status: "delivered" },
  ],
} as const satisfies IncidentRead;
const checkedAt = openedAt + 2000;
const proof = { kind: "device-streak", checkedAt } as const;
const input = {
  authorityKey: "session-a", incidentId: incident.id,
  read: { authorityKey: "session-a", incident: { ...incident, recovery: proof } },
} satisfies IncidentDeliveryInput;

function project(dto: IncidentRead) {
  return projectIncidentDelivery({ ...input, read: { ...input.read, incident: dto } });
}

test("projects all recovery kinds with the existing owner and route context", () => {
  for (const [source, kind] of [
    ["device", "device-streak"], ["collector", "monitor-streak"], ["relay", "confirmed"],
  ] as const) {
    const recovery = { kind, checkedAt };
    const dto = { ...incident, source, recovery, rawError: "private-error", transcript: "private-transcript" };
    const model = project(dto);
    assert.deepEqual(model, {
      source, state: "resolved", assigned: true, openedAt, recovery,
      current: incident.attempts[1],
      routes: { primary: [incident.attempts[0]], fallback: [incident.attempts[1]] },
    });
    assert.notEqual(model?.recovery, recovery);
  }
});

test("rejects contradictory recovery in both directions", () => {
  for (const kind of ["monitor-streak", "confirmed"] as const) {
    assert.equal(project({ ...incident, recovery: { kind, checkedAt } }), null);
  }
  for (const source of ["api", "database", "worker", "collector", "relay"] as const) {
    assert.equal(project({ ...incident, source, recovery: proof }), null);
    for (const kind of ["monitor-streak", "confirmed"] as const) {
      const recovery = { kind, checkedAt };
      assert.deepEqual(project({ ...incident, source, recovery })?.recovery, recovery);
    }
  }
});

test("legacy resolved and unresolved incidents omit recovery", () => {
  for (const state of ["resolved", "open", "acknowledged"] as const) {
    const model = project({ ...incident, state });
    assert.ok(model);
    assert.equal(Object.hasOwn(model, "recovery"), false);
  }
});

test("rejects malformed, mixed and pre-incident recovery", () => {
  for (const recovery of [
    null, undefined, "confirmed", [], {}, { kind: proof.kind }, { checkedAt },
    { ...proof, kind: "unknown" }, { ...proof, checkedAt: String(checkedAt) },
    { ...proof, checkedAt: checkedAt + 0.5 }, { ...proof, checkedAt: openedAt - 1 },
    { ...proof, checkedAt: Infinity }, { ...proof, checkedAt: 8_640_000_000_000_001 },
    { ...proof, incidentId: "case_2" }, { ...proof, deviceId: "other-device" },
    { ...proof, rawError: "private-error" }, { ...proof, transcript: "private-transcript" },
    Object.create(proof),
  ]) {
    assert.equal(project({ ...incident, recovery: recovery as IncidentRecovery }), null);
  }
  for (const state of ["open", "acknowledged"] as const) {
    assert.equal(project({ ...incident, state, recovery: proof }), null);
  }
});

test("does not project recovery after a stale incident or authority change", () => {
  for (const stale of [
    { authorityKey: null }, { authorityKey: "session-b" }, { incidentId: "case_2" }, { read: null },
  ]) {
    assert.equal(projectIncidentDelivery({ ...input, ...stale }), null);
  }
});
