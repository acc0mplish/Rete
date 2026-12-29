import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import test from "node:test";
import { openLocalRoom } from "../../client/src/lib/room.ts";
import { signRoomApproval } from "./registry/room-approval.mjs";
import { openSyntheticRoomControl } from "./registry/room-control.mjs";

const host = generateKeyPairSync("ed25519");
const gates = {
  includedInBuild: true, enabled: true, organizationAllows: true,
  entitled: true, supportsViewOnly: true,
};
const options = { hostOptIn: true, gates, hostApprovalKey: host.publicKey, clock: () => 10 };

function fixture(clock = options.clock) {
  const local = openLocalRoom(true, gates);
  const readers = new Map();
  function invite(viewer) {
    const reader = local.invite(viewer, "view-only");
    readers.set(viewer, reader);
    return reader;
  }
  const control = openSyntheticRoomControl({
    ...options, clock, trustedReader: viewer => readers.get(viewer),
  });
  function sign(member) {
    return signRoomApproval(host.privateKey, { ...control.propose(member), expiresAt: 20 });
  }
  return { local, readers, invite, control, sign };
}

for (const reason of ["revoked", "departed"]) {
  test(`clock failure during ${reason} permanently retires control and pending grants`, () => {
    let broken = false;
    const { control, invite, sign } = fixture(() => {
      if (broken) throw new Error("clock unavailable");
      return 10;
    });
    const owner = control.join(invite(1));
    const other = control.join(invite(2));
    assert.ok(control.approve(owner, sign(owner)));
    assert.ok(control.canControl(owner));
    const pending = sign(other);
    broken = true;
    assert.equal(control.remove(owner, reason), false);
    broken = false;
    assert.equal(control.canControl(owner), false);
    assert.equal(control.approve(other, pending), false);
    assert.equal(control.propose(owner), undefined);
    assert.equal(control.history().at(-1).event, "clock-invalid");
  });
}

test("only the configured adapter's exact reader may join", () => {
  assert.equal(openSyntheticRoomControl(options), undefined);
  const { control, invite } = fixture();
  const reader = invite(1);
  const foreign = openLocalRoom(true, gates).invite(1, "view-only");
  for (const claim of [1, foreign, reader.membership, { ...reader }]) {
    assert.equal(control.join(claim), undefined);
  }
  assert.equal(control.join(reader), reader.membership);
  assert.equal(control.remove(reader.membership, "revoked"), true);
  assert.equal(control.join(reader), undefined);
});

for (const cause of ["replaced", "revoked", "disconnected", "host-closed", "gate-denied", "unbound"]) {
  test(`#119 ${cause} invalidates ownership and outstanding approvals`, () => {
    const { local, readers, invite, control, sign } = fixture();
    const reader = invite(1);
    const member = control.join(reader);
    const other = control.join(invite(2));
    const token = sign(member);
    assert.equal(control.approve(member, token), true);
    assert.equal(control.canControl(member), true);
    const pending = sign(other);
    if (cause === "replaced") local.invite(1, "view-only");
    else if (cause === "host-closed") local.close();
    else if (cause === "gate-denied") local.updateGates({ ...gates, enabled: false });
    else if (cause === "unbound") readers.delete(1);
    else assert.ok(local.remove(member, cause));

    assert.equal(control.canControl(member), false);
    assert.equal(control.approve(other, pending), false);
    assert.equal(control.propose(member), undefined);
    assert.equal(control.remove(member, "revoked"), false);
    assert.equal(control.join(reader), undefined);
    if (local.closeCause() !== null) {
      assert.equal(control.propose(other), undefined);
      return;
    }
    const next = control.join(invite(1));
    assert.ok(next);
    assert.equal(control.approve(next, token), false);
    assert.equal(control.approve(next, sign(next)), true);
    assert.equal(control.canControl(member), false);
  });
}

test("approval itself detects a changed reader even when the old reader remains live", () => {
  const { control, readers, invite, sign } = fixture();
  const reader = invite(1);
  const member = control.join(reader);
  const token = sign(member);
  readers.set(1, { ...reader });
  assert.equal(control.approve(member, token), false);
  readers.set(1, reader);
  assert.equal(control.propose(member), undefined);
  assert.equal(control.join(reader), undefined);
});

test("unreadable gates revoke the owner and outstanding approvals", () => {
  const { control, invite, sign } = fixture();
  const owner = control.join(invite(1));
  const other = control.join(invite(2));
  assert.ok(control.approve(owner, sign(owner)));
  const pending = sign(other);
  let reads = 0;
  control.updateGates({ ...gates, get enabled() { reads++; throw new Error("offline"); } });
  control.updateGates(gates);
  assert.equal(reads, 1);
  assert.equal(control.canControl(owner), false);
  assert.equal(control.approve(other, pending), false);
  assert.equal(control.history().at(-1).event, "gate-denied");
});

for (const mode of ["local", "recursive", "unbound"]) {
  test(`${mode} revocation during a later lookup prevents even one stale control use`, () => {
    const local = openLocalRoom(true, gates);
    const readers = [null, local.invite(1, "view-only"), local.invite(2, "view-only")];
    let armed = false;
    const control = openSyntheticRoomControl({ ...options, trustedReader(viewer) {
      if (armed && viewer === 2) {
        armed = false;
        if (mode === "local") local.remove(owner, "revoked");
        else if (mode === "unbound") readers[1] = null;
        else control.remove(owner, "revoked");
      }
      return readers[viewer];
    } });
    const owner = control.join(readers[1]);
    const other = control.join(readers[2]);
    const sign = member => signRoomApproval(host.privateKey, { ...control.propose(member), expiresAt: 20 });
    assert.ok(control.approve(owner, sign(owner)));
    const pending = sign(other);
    armed = true;
    assert.equal(control.canControl(owner), false);
    assert.equal(control.canControl(owner), false);
    assert.equal(control.approve(other, pending), false);
  });
}

test("a peer departure during refresh cannot veto owner revocation", () => {
  const { local, invite, control, sign } = fixture();
  const owner = control.join(invite(1));
  const peer = control.join(invite(2));
  assert.ok(control.approve(owner, sign(owner)));
  assert.ok(local.remove(peer, "disconnected"));
  assert.ok(control.remove(owner, "revoked"));
  assert.equal(control.canControl(owner), false);
  assert.equal(control.propose(owner), undefined);
  assert.equal(control.history().at(-1).event, "revoked");
});

test("a dirty refresh cannot restore the previous owner on the next read", () => {
  const { local, invite, control, sign } = fixture();
  const owner = control.join(invite(1));
  const peer = control.join(invite(2));
  assert.ok(control.approve(owner, sign(owner)));
  assert.ok(local.remove(peer, "revoked"));
  assert.equal(control.canControl(owner), false);
  assert.equal(control.canControl(owner), false);
  assert.ok(control.approve(owner, sign(owner)));
});
