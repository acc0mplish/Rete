import assert from "node:assert/strict";
import { test } from "node:test";
import { ROOM_GATE_KEYS } from "../src/lib/room-gates.ts";
import type { RoomGates, RoomViewer } from "../src/lib/room-gates.ts";
import { openLocalRoom } from "../src/lib/room.ts";

const gates: RoomGates = {
  includedInBuild: true, enabled: true, organizationAllows: true,
  entitled: true, supportsViewOnly: true,
};

test("opt-in and all five fixture gates are individually required at open and during use", () => {
  assert.equal(ROOM_GATE_KEYS.length, 5);
  assert.equal(openLocalRoom(false, gates), undefined);
  assert.equal(openLocalRoom(1 as unknown as boolean, gates), undefined);
  for (const key of ROOM_GATE_KEYS) {
    for (const value of [false, undefined, "true"]) {
      const denied = { ...gates, [key]: value } as RoomGates;
      assert.equal(openLocalRoom(true, denied), undefined, key);
      const room = openLocalRoom(true, gates)!;
      const viewer = room.invite(1, "view-only")!;
      room.updateGates(denied);
      assert.equal(room.closeCause(), "gate-denied", key);
      assert.equal(viewer.snapshot().cause, "gate-denied", key);
    }
  }
});

test("viewer endpoints accept only their issued membership and expose only reading", () => {
  const room = openLocalRoom(true, gates)!;
  assert.equal(room.invite(4 as RoomViewer, "view-only"), undefined);
  for (const scope of ["control", "clipboard", "recording", "reconnect", "extra-display", undefined]) {
    assert.equal(room.invite(1, scope), undefined);
  }

  const first = room.invite(1, "view-only")!;
  const second = room.invite(2, "view-only")!;
  const anotherRoom = openLocalRoom(true, gates)!;
  const foreign = anotherRoom.invite(1, "view-only")!;
  assert.deepEqual(foreign.membership, first.membership);
  assert.equal(room.invite(1, "control"), undefined);
  assert.deepEqual(Object.keys(first).sort(), ["isCurrent", "membership", "read", "snapshot"]);
  assert.ok(Object.isFrozen(first.membership));
  assert.equal(room.publish(), true);
  assert.equal(first.read(second.membership), undefined);
  assert.equal(first.read(foreign.membership), undefined);
  assert.equal(first.read({ ...first.membership }), undefined);
  assert.equal(first.read({ ...first.membership, generation: 99 }), undefined);
  assert.equal(room.remove(foreign.membership, "revoked"), false);
  assert.equal(first.snapshot().pending, 1);
  assert.equal(first.read(first.membership)?.frame.sequence, 1);
  assert.equal(second.read(second.membership)?.frame.sequence, 1);
});
