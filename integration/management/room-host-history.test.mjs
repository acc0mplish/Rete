import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import test from "node:test";
import { openLocalRoom } from "../../client/src/lib/room.ts";
import { signRoomApproval } from "./registry/room-approval.mjs";
import { openSyntheticRoomInput } from "./registry/room-local-input.mjs";

const keys = generateKeyPairSync("ed25519");
const gates = { includedInBuild: true, enabled: true, organizationAllows: true,
  entitled: true, supportsViewOnly: true };

function fixture() {
  const local = openLocalRoom(true, gates);
  const readers = new Map();
  const options = {
    hostOptIn: true, gates, clock: () => 10, hostApprovalKey: keys.publicKey,
    trustedReader: viewer => readers.get(viewer),
  };
  const input = openSyntheticRoomInput(options);
  function invite(viewer) {
    const reader = local.invite(viewer, "view-only");
    readers.set(viewer, reader);
    return reader;
  }
  function approve(member) {
    const grant = input.propose(member);
    assert.ok(grant);
    assert.equal(input.approve(member, signRoomApproval(keys.privateKey, { ...grant, expiresAt: 20 })), true);
  }
  return { local, input, invite, approve, options };
}

test("host audit preserves ordered entry, admission, handoff, replacement, demotion and end", () => {
  const { input, invite, approve } = fixture();
  assert.deepEqual(input.hostHistory(), []);
  const first = input.join(invite(1));
  const second = input.join(invite(2));
  assert.deepEqual(input.timeline(second), []);
  approve(first);
  const point = Object.freeze({ x: 27, y: 43 });
  assert.equal(input.move(first, 1, point), true);
  assert.equal(input.move({ ...first }, 2, point), false);
  assert.equal(input.move(first, 1, point), false);
  assert.equal(input.move(second, 1, point), false);
  approve(second);
  const next = invite(1);
  assert.equal(input.join(next), undefined);
  const replacement = input.join(next);
  assert.deepEqual(input.timeline(replacement), []);
  assert.equal(input.move(first, 2, point), false);
  assert.equal(input.move(second, 2, point), false);
  approve(replacement);
  approve(second);
  assert.equal(input.canControl(second), true);
  assert.equal(input.demoteAll(), true);
  assert.equal(input.move(second, 3, point), false);
  assert.equal(input.remove(second, "revoked"), true);
  const beforeClose = input.hostHistory();
  input.close();
  assert.equal(input.move(replacement, 1, point), false);
  input.close();

  const row = (sequence, kind, result, fields = {}) => ({ sequence, at: 10, kind, result, ...fields });
  const one = { viewer: 1, generation: 1 };
  const two = { viewer: 2, generation: 2 };
  const three = { viewer: 1, generation: 3 };
  assert.deepEqual(input.hostHistory(), [
    row(1, "entry", "joined", { actor: one }),
    row(2, "entry", "joined", { actor: two }),
    row(3, "transition", "approved", { from: null, to: one }),
    row(4, "admission", "authorized", { actor: one }),
    row(5, "admission", "denied", { actor: two }),
    row(6, "transition", "approved", { from: one, to: two }),
    row(7, "leave", "replaced", { actor: one }),
    row(8, "transition", "reader-invalidated", { from: two, to: null }),
    row(9, "entry", "joined", { actor: three }),
    row(10, "admission", "denied", { actor: two }),
    row(11, "transition", "approved", { from: null, to: three }),
    row(12, "transition", "approved", { from: three, to: two }),
    row(13, "transition", "revoked", { from: two, to: null }),
    row(14, "demotion", "demoted"),
    row(15, "admission", "denied", { actor: two }),
    row(16, "leave", "revoked", { actor: two }),
    row(17, "leave", "host-closed", { actor: three }),
    row(18, "end", "host-closed"),
  ]);
  assert.equal(beforeClose.length, 16);
  assert.ok(Object.isFrozen(beforeClose) && Object.isFrozen(beforeClose[0]) && Object.isFrozen(beforeClose[0].actor));
  assert.deepEqual(input.timeline(first).map(event => event.result), ["approved", "authorized", "approved", "denied"]);
  assert.deepEqual(input.timeline(replacement).map(event => event.result), ["approved", "approved", "denied"]);
  assert.deepEqual(input.timeline(second).map(event => event.result), [
    "denied", "approved", "reader-invalidated", "denied", "approved", "revoked", "denied",
  ]);
});

test("host audit stays bounded and stops at gate loss", () => {
  const { input, invite, options, local } = fixture();
  assert.equal(openSyntheticRoomInput({ ...options, hostOptIn: false }), undefined);
  for (const gate of Object.keys(gates)) {
    assert.equal(openSyntheticRoomInput({ ...options, gates: { ...gates, [gate]: false } }), undefined);
  }
  const member = input.join(invite(1));
  const peer = input.join(invite(2));
  const point = Object.freeze({ x: 1, y: 2 });
  for (let sequence = 1; sequence <= 65; sequence++) assert.equal(input.move(member, sequence, point), false);
  assert.equal(local.remove(peer, "revoked"), true);
  assert.equal(input.hostHistory().at(-1).result, "revoked");
  input.updateGates({ ...gates, entitled: false });
  const ended = input.hostHistory();
  assert.equal(ended.length, 64);
  assert.deepEqual(ended.map(event => event.sequence), Array.from({ length: 64 }, (_, index) => index + 7));
  assert.deepEqual(ended.slice(-3).map(event => [event.kind, event.result]), [
    ["leave", "revoked"], ["leave", "gate-denied"], ["end", "gate-denied"],
  ]);
  assert.equal(input.move(member, 66, point), false);
  assert.equal(input.join(invite(1)), undefined);
  assert.deepEqual(input.hostHistory(), ended);
});
