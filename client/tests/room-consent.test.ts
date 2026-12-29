import assert from "node:assert/strict";
import { test } from "node:test";
import { openLocalRoomConsent } from "../src/lib/room-consent.ts";
import type { LocalRoomConsent } from "../src/lib/room-consent.ts";
import { ROOM_GATE_KEYS } from "../src/lib/room-gates.ts";
import type { RoomGates } from "../src/lib/room-gates.ts";
import type { RoomActor } from "../src/lib/room-events.ts";

const gates = {
  includedInBuild: true, enabled: true, organizationAllows: true,
  entitled: true, supportsViewOnly: true,
};

function claim(room: LocalRoomConsent, actor: RoomActor) {
  return room.snapshot().participants.find(row => row.actor === actor)!.claim;
}

function consent(room: LocalRoomConsent, actor: RoomActor, value = true) {
  assert.equal(room.setConsent(actor, claim(room, actor), value), true);
}

test("only explicit consent by every current eligible participant makes the room eligible", () => {
  const room = openLocalRoomConsent(true, gates)!;
  assert.equal(room.snapshot().canRecord, false);
  consent(room, "host");
  assert.equal(room.snapshot().canRecord, true);
  const first = room.invite(1)!.membership;
  const second = room.invite(2)!.membership;
  consent(room, first);
  assert.equal(room.snapshot().canRecord, false);
  consent(room, second);
  assert.equal(room.snapshot().canRecord, true);

  consent(room, first, false);
  assert.equal(room.snapshot().canRecord, false);
  consent(room, first);
  const replacement = room.invite(1)!.membership;
  assert.equal(room.snapshot().canRecord, false);
  consent(room, replacement);
  assert.equal(room.setEligible(second, false), true);
  assert.equal(room.snapshot().canRecord, false);
  assert.equal(room.setConsent(second, claim(room, second), true), false);
  const renewedSecond = room.invite(2)!.membership;
  assert.equal(room.setConsent(renewedSecond, claim(room, renewedSecond), true), false);
  assert.equal(room.setEligible(renewedSecond, true), true);
  assert.equal(room.snapshot().canRecord, false);
  consent(room, renewedSecond);
  assert.equal(room.snapshot().canRecord, true);
  consent(room, renewedSecond, false);
  assert.equal(room.leave(renewedSecond), true);
  assert.equal(room.snapshot().canRecord, true);
});

test("forged, foreign, wrong-member, stale, and replayed claims cannot change consent", () => {
  const room = openLocalRoomConsent(true, gates)!;
  const first = room.invite(1)!.membership;
  const foreign = openLocalRoomConsent(true, gates)!;
  const foreignFirst = foreign.invite(1)!.membership;
  const stale = claim(room, first);
  const second = room.invite(2)!.membership;
  const current = claim(room, first);
  assert.deepEqual(foreignFirst, first);
  assert.equal(room.setConsent(first, stale, true), false);
  assert.equal(room.setConsent(first, { ...current }, true), false);
  assert.equal(room.setConsent(first, claim(foreign, foreignFirst), true), false);
  assert.equal(room.setConsent(foreignFirst, current, true), false);
  assert.equal(room.setConsent({ ...first }, current, true), false);
  assert.equal(room.setConsent(second, current, true), false);
  assert.equal(room.setConsent(first, current, true), true);
  const withdrawal = claim(room, first);
  assert.equal(room.setConsent(first, withdrawal, false), true);
  assert.equal(room.setConsent(first, current, true), false);
  assert.equal(room.setConsent(first, withdrawal, true), false);
  const replaced = claim(room, first);
  const replacement = room.invite(1)!.membership;
  assert.equal(room.setConsent(first, replaced, true), false);
  assert.equal(room.setConsent(replacement, replaced, true), false);
  assert.equal(room.leave(first), false);
  const beforeEligibility = claim(room, replacement);
  room.setEligible(replacement, false);
  room.setEligible(replacement, true);
  assert.equal(room.setConsent(replacement, beforeEligibility, true), false);
  assert.equal(room.snapshot().canRecord, false);
});

for (const leave of [false, true]) {
  test(`ineligibility survives ${leave ? "leave and rejoin" : "replacement"} until explicitly restored`, () => {
    for (const gate of ROOM_GATE_KEYS) {
      const room = openLocalRoomConsent(true, gates)!;
      const old = room.invite(1)!.membership;
      consent(room, "host");
      consent(room, old);
      assert.equal(room.setEligible(old, false), true);
      if (leave) assert.equal(room.leave(old), true);
      const next = room.invite(1)!.membership;
      const blocked = claim(room, next);
      assert.equal(room.setEligible(old, true), false);
      assert.equal(room.setEligible({ ...next }, true), false);
      assert.equal(room.simulateControl(next), false);
      assert.equal(room.setConsent(next, blocked, true), false);
      assert.equal(room.snapshot().canRecord, false);
      assert.equal(room.setEligible(next, true), true);
      assert.equal(room.setConsent(next, blocked, true), false);
      assert.equal(room.snapshot().canRecord, false);
      consent(room, next);
      assert.equal(room.snapshot().canRecord, true);
      room.updateGates({ ...gates, [gate]: false });
      room.updateGates(gates);
      assert.equal(room.snapshot().canRecord, false);
      assert.equal(room.invite(1), undefined);
    }
  });
}

test("five strict gates and host opt-in are required, and closure invalidates consent", () => {
  assert.equal(openLocalRoomConsent(false, gates), undefined);
  for (const gate of ROOM_GATE_KEYS) {
    const { [gate]: _omitted, ...missing } = gates;
    for (const denied of [{ ...gates, [gate]: false }, { ...gates, [gate]: "true" }, missing]) {
      assert.equal(openLocalRoomConsent(true, denied as RoomGates), undefined);
      const room = openLocalRoomConsent(true, gates)!;
      const reader = room.invite(1)!;
      consent(room, "host");
      consent(room, reader.membership);
      assert.equal(room.snapshot().canRecord, true);
      const old = claim(room, reader.membership);
      room.updateGates(denied as RoomGates);
      room.updateGates(gates);
      assert.equal(room.snapshot().cause, "gate-denied");
      assert.equal(reader.snapshot().cause, "gate-denied");
      assert.equal(room.snapshot().canRecord, false);
      assert.equal(room.setConsent(reader.membership, old, true), false);
      assert.equal(room.invite(2), undefined);
    }
  }
  const room = openLocalRoomConsent(true, gates)!;
  const old = claim(room, "host");
  room.close();
  assert.equal(room.snapshot().cause, "host-closed");
  assert.equal(room.snapshot().canRecord, false);
  assert.equal(room.setConsent("host", old, true), false);
});
