import assert from "node:assert/strict";
import { test } from "node:test";
import { openLocalRoomConsent } from "../src/lib/room-consent.ts";

const gates = {
  includedInBuild: true, enabled: true, organizationAllows: true,
  entitled: true, supportsViewOnly: true,
};

test("history records only ordered synthetic role transitions and registration identity", () => {
  const room = openLocalRoomConsent(true, gates)!;
  const first = room.invite(1)!.membership;
  const second = room.invite(2)!.membership;
  const foreign = openLocalRoomConsent(true, gates)!.invite(1)!.membership;
  assert.equal(room.simulateControl(foreign), false);
  assert.equal(room.simulateControl({ ...first }), false);
  assert.equal(room.simulateControl("host"), true);
  assert.equal(room.simulateControl("host"), false);
  assert.equal(room.simulateControl(first), true);
  const old = room.snapshot().events;
  const replacement = room.invite(1)!.membership;
  assert.equal(room.simulateControl(first), false);
  assert.equal(room.simulateControl(replacement), true);
  assert.equal(room.setEligible(replacement, false), true);
  assert.equal(room.simulateControl(replacement), false);
  assert.equal(room.simulateControl(second), true);
  assert.equal(room.leave(second), true);
  assert.equal(room.simulateControl(second), false);
  assert.equal(room.simulateControl("host"), true);
  room.close();
  assert.equal(room.simulateControl("host"), false);

  const host = { role: "host", viewer: null, generation: null };
  const viewer1 = { role: "viewer", viewer: 1, generation: 1 };
  const viewer2 = { role: "viewer", viewer: 2, generation: 2 };
  const viewer3 = { role: "viewer", viewer: 1, generation: 3 };
  const events = room.snapshot().events;
  assert.equal(old.length, 2);
  assert.ok(Object.isFrozen(events));
  assert.deepEqual(events.map(event => {
    assert.deepEqual(Object.keys(event).sort(), ["at", "from", "sequence", "to"]);
    assert.equal(new Date(event.at).toISOString(), event.at);
    assert.ok(Object.isFrozen(event));
    assert.ok(Object.isFrozen(event.from) && Object.isFrozen(event.to));
    return [event.sequence, event.from, event.to];
  }), [
    [1, null, host], [2, host, viewer1], [3, viewer1, null], [4, null, viewer3],
    [5, viewer3, null], [6, null, viewer2], [7, viewer2, null], [8, null, host],
    [9, host, null],
  ]);
});

test("gate denial ends active simulated control exactly once", () => {
  const room = openLocalRoomConsent(true, gates)!;
  room.simulateControl("host");
  room.updateGates({ ...gates, entitled: false });
  room.updateGates({ ...gates, enabled: false });
  room.close();
  assert.equal(room.simulateControl("host"), false);
  assert.deepEqual(room.snapshot().events.map(event => event.to?.role ?? null), ["host", null]);
});
