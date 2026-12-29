import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import test from "node:test";
import { openLocalRoom } from "../../client/src/lib/room.ts";
import { openSyntheticGuestControl } from "./registry/guest-control-grade.mjs";
import { signRoomApproval } from "./registry/room-approval.mjs";
import { ROOM_GUEST_FIXTURE_SOURCE } from "./registry/room-guest.mjs";

const host = generateKeyPairSync("ed25519");
const gates = {
  includedInBuild: true, enabled: true, organizationAllows: true,
  entitled: true, supportsViewOnly: true,
};

export function fixture() {
  let time = 10;
  const local = openLocalRoom(true, gates);
  const viewers = new Map();
  const control = openSyntheticGuestControl({
    source: ROOM_GUEST_FIXTURE_SOURCE, hostOptIn: true, gates,
    hostApprovalKey: host.publicKey, clock: () => time,
    trustedBinding: viewer => viewers.get(viewer),
  });
  function join(viewer, tab = {}, authority = {}) {
    const reader = local.invite(viewer, "view-only");
    const binding = Object.freeze({ reader, tab, authority });
    viewers.set(viewer, binding);
    const membership = control.join(binding);
    assert.equal(membership, reader.membership);
    return { ...binding, membership };
  }
  const sign = membership => signRoomApproval(host.privateKey, {
    ...control.propose(membership), expiresAt: 20,
  });
  const request = ({ tab, membership, authority }, kind = "basic-indicator") =>
    control.request(tab, membership, authority, kind);

  return { control, local, viewers, join, sign, request, expire: () => { time = 20; } };
}

test("only a current signed approval permits the basic indicator", () => {
  const { control, join, request, sign, expire } = fixture();
  const guest = join(1);
  const required = { action: "basic-indicator", decision: "deny", reason: "approval-required" };
  assert.deepEqual(request(guest), required);
  const token = sign(guest.membership);
  assert.equal(control.approve(guest.membership, token.slice(0, -1)), false);
  assert.deepEqual(request(guest), required);
  assert.equal(control.approve(guest.membership, token), true);
  assert.deepEqual(request(guest), { action: "basic-indicator", decision: "allow", reason: "approved" });
  for (const kind of ["device", "file", "shell"]) {
    assert.deepEqual(request(guest, kind), { action: kind, decision: "deny", reason: "outside-web-grade" });
  }
  const objectKind = { action: "basic-indicator" };
  assert.deepEqual(request(guest, objectKind), { action: "unknown", decision: "deny", reason: "unknown-action" });
  expire();
  assert.deepEqual(request(guest), required);
  assert.equal(control.approve(guest.membership, token), false);
});

test("lookalike tab, membership and authority handles are denied and recorded", () => {
  const { control, join, request, sign } = fixture();
  const guest = join(1);
  assert.equal(control.approve(guest.membership, sign(guest.membership)), true);
  for (const key of ["tab", "membership", "authority"]) {
    const denial = request({ ...guest, [key]: { ...guest[key] } });
    assert.deepEqual(denial, { action: "basic-indicator", decision: "deny", reason: "binding-stale" });
    assert.equal(control.receipts().at(-1), denial);
    assert.ok(Object.isFrozen(denial));
  }
  for (let i = 0; i < 32; i++) request(guest, "file");
  assert.equal(control.receipts().length, 32);
  assert.ok(control.receipts().every(receipt => receipt.reason === "outside-web-grade"));
});
