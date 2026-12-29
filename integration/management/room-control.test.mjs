import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import test from "node:test";
import { signRoomApproval } from "./registry/room-approval.mjs";
import { openSyntheticRoomControl } from "./registry/room-control.mjs";

import { openLocalRoom } from "../../client/src/lib/room.ts";

const host = generateKeyPairSync("ed25519");
const gates = {
  includedInBuild: true,
  enabled: true,
  organizationAllows: true,
  entitled: true,
  supportsViewOnly: true,
};

function fixture(overrides = {}) {
  let now = 10;
  const local = openLocalRoom(true, gates);
  const readers = new Map();
  const room = openSyntheticRoomControl({
    trustedReader: viewer => readers.get(viewer),
    hostOptIn: true, gates, hostApprovalKey: host.publicKey, clock: () => now, ...overrides,
  });
  function join(viewer) {
    const reader = local.invite(viewer, "view-only");
    readers.set(viewer, reader);
    return room.join(reader);
  }
  return { room, join, setTime: time => { now = time; } };
}

function approve(proposal, expiresAt = 20) {
  return signRoomApproval(host.privateKey, { ...proposal, expiresAt });
}

test("host approves one current contender and transfer blocks the previous owner", () => {
  const { room, join } = fixture();
  const first = join(1);
  const second = join(2);
  const third = join(3);
  const proposal = room.propose(first);
  const firstToken = approve(proposal);
  const secondToken = approve(room.propose(second));

  assert.ok(Object.isFrozen(proposal));
  assert.equal(room.approve(first, proposal), false);
  assert.equal(room.canControl(first), false);
  assert.equal(room.approve({ ...first }, firstToken), false);
  assert.equal(room.approve(second, firstToken), false);
  assert.equal(room.approve(first, firstToken), true);
  assert.equal(room.approve(second, secondToken), false);
  assert.equal(room.canControl(first), true);

  const nextToken = approve(room.propose(second));
  const competingToken = approve(room.propose(third));
  assert.equal(room.approve(second, nextToken), true);
  assert.equal(room.approve(third, competingToken), false);
  assert.equal(room.canControl(first), false);
  assert.equal(room.canControl(second), true);
  assert.equal(room.canControl(third), false);
  assert.equal(room.approve(first, firstToken), false);
  assert.equal(room.approve(second, nextToken), false);
});

for (const event of ["expired", "departed", "revoked"]) {
  test(`${event} blocks old owner and forces independent approval`, () => {
    const { room, join, setTime } = fixture();
    const first = join(1);
    const second = join(2);
    assert.equal(room.approve(first, approve(room.propose(first))), true);
    const stale = approve(room.propose(second), 30);

    if (event === "expired") {
      setTime(20);
    } else {
      assert.equal(room.remove({ ...first }, event), false);
      assert.equal(room.remove(first, event), true);
    }
    assert.equal(room.canControl(first), false);
    assert.equal(room.canControl(second), false);
    assert.equal(room.approve(second, stale), false);
    if (event !== "expired") {
      assert.ok(join(1));
      assert.equal(room.canControl(first), false);
      assert.equal(room.propose(first), undefined);
    }
    assert.equal(room.approve(second, approve(room.propose(second), 30)), true);
    assert.equal(room.canControl(second), true);
    assert.ok(room.history().some(receipt => receipt.event === event));
  });
}

test("rejoin rejects an approval for the old membership, even before it expires", () => {
  const { room, join } = fixture();
  const original = join(1);
  const token = approve(room.propose(original));
  assert.equal(room.remove(original, "departed"), true);
  const replacement = join(1);
  assert.equal(room.approve(original, token), false);
  assert.equal(room.approve(replacement, token), false);
  assert.equal(room.approve(replacement, approve(room.propose(replacement))), true);
});

for (const gate of Object.keys(gates)) {
  test(`${gate} fails closed at opening and during ownership`, () => {
    const denied = { ...gates, [gate]: false };
    assert.equal(fixture({ gates: denied }).room, undefined);
    assert.equal(fixture({ gates: { ...gates, [gate]: "true" } }).room, undefined);
    const { room, join } = fixture();
    const first = join(1);
    const second = join(2);
    assert.equal(room.approve(first, approve(room.propose(first))), true);
    const pending = approve(room.propose(second));

    room.updateGates(denied);
    room.updateGates(gates);
    assert.equal(room.canControl(first), false);
    assert.equal(room.approve(second, pending), false);
    assert.equal(room.propose(second), undefined);
    assert.equal(join(3), undefined);
    assert.equal(room.history().at(-1).event, "gate-denied");
  });
}

test("host close is terminal and receipts contain only event and generation", () => {
  assert.equal(fixture({ hostOptIn: false }).room, undefined);
  const { room, join } = fixture();
  const member = join(1);
  const token = approve(room.propose(member));
  assert.equal(room.approve(member, token), true);
  room.close();
  room.close();
  assert.equal(room.canControl(member), false);
  assert.equal(room.approve(member, token), false);
  assert.equal(join(2), undefined);
  assert.deepEqual(room.history(), [
    { event: "joined", generation: 1 },
    { event: "approved", generation: 2 },
    { event: "host-closed", generation: 2 },
  ]);
  assert.ok(Object.isFrozen(room.history()));
  assert.ok(room.history().every(Object.isFrozen));
});
