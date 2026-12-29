import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import test from "node:test";
import { openLocalRoom } from "../../client/src/lib/room.ts";
import { signRoomApproval } from "./registry/room-approval.mjs";
import { openSyntheticRoomControl } from "./registry/room-control.mjs";

const host = generateKeyPairSync("ed25519");
const gates = { includedInBuild: true, enabled: true, organizationAllows: true,
  entitled: true, supportsViewOnly: true };

function fixture() {
  let now = 10;
  const local = openLocalRoom(true, gates);
  const readers = new Map();
  const control = openSyntheticRoomControl({
    hostOptIn: true, gates, hostApprovalKey: host.publicKey, clock: () => now,
    trustedReader: viewer => readers.get(viewer),
  });
  return {
    control, local, tick: () => ++now,
    join(viewer) {
      const reader = local.invite(viewer, "view-only");
      readers.set(viewer, reader);
      return control.join(reader);
    },
    token: member => signRoomApproval(host.privateKey, { ...control.propose(member), expiresAt: 20 }),
  };
}

test("exact memberships see chronological transitions and inert admission outcomes", () => {
  const { control, join, tick, token } = fixture();
  const first = join(1);
  const second = join(2);
  const observer = join(3);
  const stale = token(second);
  assert.equal(control.admitTestAction(first, 1), false);
  assert.equal(control.approve(first, token(first)), true);
  assert.equal(control.approve(second, stale), false);
  assert.equal(control.admitTestAction(first, 1), false);
  assert.equal(control.admitTestAction(first, 2), true);
  const snapshot = control.timeline(first);
  tick();
  assert.equal(control.approve(second, token(second)), true);
  assert.equal(control.admitTestAction(first, 3), false);
  assert.equal(control.admitTestAction(second, 1), true);
  assert.deepEqual(control.timeline(observer), []);
  assert.deepEqual(control.timeline({ ...first }), []);
  const a = { viewer: 1, generation: 1 };
  const b = { viewer: 2, generation: 2 };
  assert.deepEqual(control.timeline(first), [
    { sequence: 1, at: 10, kind: "admission", actor: a, result: "denied" },
    { sequence: 2, at: 10, kind: "transition", from: null, to: a, result: "approved" },
    { sequence: 3, at: 10, kind: "admission", actor: a, result: "authorized" },
    { sequence: 4, at: 11, kind: "transition", from: a, to: b, result: "approved" },
    { sequence: 5, at: 11, kind: "admission", actor: a, result: "denied" },
  ]);
  assert.deepEqual(control.timeline(second).map(event => event.sequence), [1, 2]);
  assert.equal(snapshot.length, 3);
  assert.ok(Object.isFrozen(snapshot) && snapshot.every(Object.isFrozen));
  assert.ok(Object.isFrozen(snapshot[2].actor));
  assert.deepEqual(control.history(), [
    { event: "joined", generation: 1 }, { event: "joined", generation: 2 },
    { event: "joined", generation: 3 }, { event: "approved", generation: 4 },
    { event: "approved", generation: 5 },
  ]);
});

test("replacement gets a fresh sequence and requires its own signed approval", () => {
  const { control, join, local, token } = fixture();
  const first = join(1);
  const grant = token(first);
  assert.equal(control.approve(first, grant), true);
  for (const invalid of [0, -1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
    assert.equal(control.admitTestAction(first, invalid), false);
  }
  assert.equal(control.admitTestAction({ ...first }, 1), false);
  assert.equal(control.admitTestAction(first, 1), true);
  assert.equal(local.remove(first, "revoked"), true);
  assert.equal(control.admitTestAction(first, 2), false);
  const replacement = join(1);
  assert.deepEqual(control.timeline(replacement), []);
  assert.equal(control.approve(replacement, grant), false);
  assert.equal(control.approve(replacement, token(replacement)), true);
  assert.equal(control.admitTestAction(replacement, 1), true);
  assert.deepEqual(control.timeline(first).map(event => event.result),
    ["approved", "authorized", "reader-invalidated", "denied"]);
  assert.equal(control.timeline(replacement)[0].to.generation, 2);
});

test("bounded audit window preserves monotonic ordering", () => {
  const { control, join } = fixture();
  const member = join(1);
  for (let sequence = 1; sequence <= 70; sequence++) {
    assert.equal(control.admitTestAction(member, sequence), false);
  }
  assert.deepEqual(control.timeline(member).map(event => event.sequence),
    Array.from({ length: 64 }, (_, index) => index + 7));
});

test("a matching viewer number and generation from a different room confer no authority", () => {
  const first = fixture();
  const second = fixture();
  const member = first.join(1);
  const foreign = second.join(1);
  const otherRoomGrant = second.token(foreign);
  assert.equal(first.control.approve(member, otherRoomGrant), false);
  assert.equal(first.control.approve(member, first.token(member)), true);
  assert.equal(first.control.admitTestAction(foreign, 1), false);
  assert.deepEqual(first.control.timeline(foreign), []);
  assert.equal(first.control.admitTestAction(member, 1), true);
  assert.equal(first.control.remove(member, "revoked"), true);
  assert.equal(first.control.admitTestAction(member, 2), false);
  assert.deepEqual(first.control.timeline(member).map(event => event.result),
    ["approved", "authorized", "revoked", "denied"]);
});
