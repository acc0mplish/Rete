import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import test from "node:test";
import { signRoomApproval, verifyRoomApproval } from "./registry/room-approval.mjs";
import { openSyntheticRoomControl } from "./registry/room-control.mjs";

import { openLocalRoom } from "../../client/src/lib/room.ts";

const host = generateKeyPairSync("ed25519");
const outsider = generateKeyPairSync("ed25519");
const gates = {
  includedInBuild: true,
  enabled: true,
  organizationAllows: true,
  entitled: true,
  supportsViewOnly: true,
};

function openRoom() {
  const reader = openLocalRoom(true, gates).invite(1, "view-only");
  const room = openSyntheticRoomControl({
    trustedReader: viewer => viewer === 1 ? reader : undefined,
    hostOptIn: true, gates, hostApprovalKey: host.publicKey, clock: () => 10,
  });
  return { room, member: room.join(reader) };
}

test("registry rejects signed wrong scopes, forged approvals, and expired approvals", () => {
  const { room, member } = openRoom();
  const proposal = room.propose(member);
  const claims = { ...proposal, expiresAt: 20 };
  const { room: otherRoom, member: otherMembership } = openRoom();
  const valid = signRoomApproval(host.privateKey, claims);
  const [payload, signature] = valid.split(".");
  const alteredPayload = signRoomApproval(host.privateKey, { ...claims, expiresAt: 30 }).split(".")[0];
  const denied = [
    signRoomApproval(outsider.privateKey, claims),
    signRoomApproval(host.privateKey, { ...claims, roomId: otherRoom.propose(otherMembership).roomId }),
    signRoomApproval(host.privateKey, { ...claims, generation: 0 }),
    signRoomApproval(host.privateKey, { ...claims, viewer: 2 }),
    signRoomApproval(host.privateKey, { ...claims, expiresAt: 10 }),
    `${alteredPayload}.${signature}`,
    `${payload}.${signature}=`,
    `${valid}\n`,
    [valid, valid],
    `${valid}.${valid}`,
  ];
  for (const token of denied) {
    assert.equal(room.approve(member, token), false);
    assert.equal(room.canControl(member), false);
  }
  assert.equal(otherRoom.approve(otherMembership, valid), false);
  assert.equal(room.approve(member, valid), true);
  assert.equal(room.canControl(member), true);
  assert.deepEqual(room.history().map(receipt => receipt.event), ["joined", "approved"]);
});

test("approval verifier requires the pinned public key and exact expiry boundary", () => {
  const proposal = { roomId: "fixture", generation: 2, viewer: 3 };
  const token = signRoomApproval(host.privateKey, { ...proposal, expiresAt: 12 });
  assert.equal(verifyRoomApproval(host.publicKey, token, proposal, 11), 12);
  assert.equal(verifyRoomApproval(host.publicKey, token, proposal, 12), undefined);
  assert.equal(verifyRoomApproval(outsider.publicKey, token, proposal, 11), undefined);
  assert.equal(verifyRoomApproval(host.privateKey, token, proposal, 11), undefined);
});
