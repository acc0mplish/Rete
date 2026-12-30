import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import test from "node:test";
import { openLocalRoom } from "../../client/src/lib/room.ts";
import { signRoomApproval } from "./registry/room-approval.mjs";
import { openSyntheticRoomInput } from "./registry/room-local-input.mjs";

const host = generateKeyPairSync("ed25519");
const gates = {
  includedInBuild: true, enabled: true, organizationAllows: true,
  entitled: true, supportsViewOnly: true,
};

function fixture(hooks = {}) {
  let now = 10;
  const local = openLocalRoom(true, gates);
  const readers = new Map();
  const input = openSyntheticRoomInput({
    hostOptIn: true, gates, hostApprovalKey: host.publicKey,
    clock() {
      hooks.clock?.(input);
      return now;
    },
    trustedReader(viewer) {
      hooks.lookup?.(viewer, { local, readers, input });
      return readers.get(viewer);
    },
  });
  function invite(viewer) {
    const reader = local.invite(viewer, "view-only");
    readers.set(viewer, reader);
    return reader;
  }
  const join = viewer => input.join(invite(viewer));
  const token = (member, expiresAt = 20) =>
    signRoomApproval(host.privateKey, { ...input.propose(member), expiresAt });
  const point = (x, y) => Object.freeze({ x, y });
  return { input, local, readers, invite, join, token, point,
    setTime: time => { now = time; } };
}

test("ownership transfer blocks the old owner immediately and needs new approval", () => {
  const f = fixture();
  const first = f.join(1);
  const second = f.join(2);
  const firstToken = f.token(first, 30);
  assert.equal(f.input.approve(first, firstToken), true);
  assert.equal(f.input.move(first, 1, f.point(10, 20)), true);
  assert.ok(f.input.propose(second));
  assert.equal(f.input.canControl(second), false);
  assert.equal(f.input.move(second, 1, f.point(1, 2)), false);
  assert.equal(f.input.approve(second, f.token(second, 30)), true);
  assert.equal(f.input.move(first, 2, f.point(11, 21)), false);
  assert.equal(f.input.canControl(first), false);
  assert.equal(f.input.canControl(second), true);
  assert.equal(f.input.move(second, 2, f.point(3, 4)), true);
  assert.equal(f.input.approve(first, firstToken), false);
  assert.equal(f.input.approve(first, f.token(first, 40)), true);
  assert.equal(f.input.move(first, 3, f.point(5, 6)), true);
  assert.deepEqual(f.input.canvas().pointer, { x: 5, y: 6 });
  assert.equal(f.input.canvas().deliveries, 3);
});

test("rejoin replacement retires the old membership and approval", () => {
  const f = fixture();
  const old = f.join(1);
  const oldToken = f.token(old, 30);
  assert.equal(f.input.approve(old, oldToken), true);
  assert.equal(f.input.move(old, 1, f.point(7, 8)), true);
  const reader = f.invite(1);
  assert.equal(f.input.canControl(old), false);
  const replacement = f.input.join(reader);
  assert.ok(replacement);
  assert.equal(f.input.move(old, 2, f.point(9, 10)), false);
  assert.equal(f.input.canvas().pointer.x, 7);
  assert.equal(f.input.approve(replacement, oldToken), false);
  assert.equal(f.input.move(replacement, 1, f.point(9, 10)), false);
  assert.equal(f.input.approve(replacement, f.token(replacement)), true);
  assert.equal(f.input.move(replacement, 2, f.point(9, 10)), true);
  assert.deepEqual(f.input.canvas().pointer, { x: 9, y: 10 });
  assert.deepEqual(f.input.timeline(old).map(event => event.result),
    ["approved", "authorized", "reader-invalidated", "denied"]);
});

for (const cause of ["revoked", "departed", "expired", "host-closed"]) {
  test(`${cause} blocks delivery immediately and invalidates approval`, () => {
    const f = fixture();
    const owner = f.join(1);
    const peer = f.join(2);
    const oldToken = f.token(owner, 30);
    assert.equal(f.input.approve(owner, oldToken), true);
    assert.equal(f.input.move(owner, 1, f.point(1, 1)), true);
    const expired = cause === "expired";
    if (expired) {
      f.setTime(29);
      assert.equal(f.input.move(owner, 2, f.point(2, 2)), true);
      f.setTime(30);
    } else if (cause === "host-closed") f.input.close();
    else assert.equal(f.input.remove(owner, cause), true);
    const before = f.input.canvas().deliveries;
    assert.equal(f.input.move(owner, expired ? 3 : 2, f.point(9, 9)), false);
    if (expired) {
      f.setTime(31);
      assert.equal(f.input.move(owner, 4, f.point(9, 9)), false);
    }
    assert.equal(f.input.canvas().deliveries, before);
    assert.equal(f.input.canControl(owner), false);
    const rows = f.input.timeline(owner);
    assert.deepEqual(rows.map(event => event.result), expired
      ? ["approved", "authorized", "authorized", "expired", "denied", "denied"]
      : ["approved", "authorized", cause, "denied"]);
    if (expired) {
      assert.deepEqual(rows.map(event => event.at), [10, 10, 29, 30, 30, 31]);
      assert.deepEqual(f.input.canvas().pointer, { x: 2, y: 2 });
      assert.equal(f.input.approve(owner, oldToken), false);
      assert.equal(f.input.approve(owner, f.token(owner, 40)), true);
      assert.equal(f.input.move(owner, 4, f.point(9, 9)), false);
      assert.equal(f.input.move(owner, 5, f.point(3, 3)), true);
    } else if (cause === "host-closed") {
      assert.equal(f.input.approve(owner, oldToken), false);
    } else {
      assert.equal(f.input.approve(peer, f.token(peer)), true);
      assert.equal(f.input.move(peer, 1, f.point(4, 4)), true);
    }
  });
}

for (const gate of Object.keys(gates)) {
  test(`${gate} denial blocks delivery and expires prior approvals`, () => {
    const f = fixture();
    const owner = f.join(1);
    const peer = f.join(2);
    assert.equal(f.input.approve(owner, f.token(owner, 30)), true);
    assert.equal(f.input.move(owner, 1, f.point(1, 1)), true);
    const pending = f.token(peer, 30);
    f.input.updateGates({ ...gates, [gate]: false });
    const before = f.input.canvas().deliveries;
    assert.equal(f.input.move(owner, 2, f.point(2, 2)), false);
    assert.equal(f.input.canvas().deliveries, before);
    assert.equal(f.input.approve(peer, pending), false);
    assert.equal(f.input.canControl(peer), false);
    assert.equal(f.input.history().at(-1).event, "gate-denied");
    f.input.updateGates(gates);
    assert.equal(f.input.canControl(owner), false);
  });
}

test("host demote all keeps viewers, revokes old approvals and needs new approval", () => {
  const f = fixture();
  const first = f.join(1);
  const second = f.join(2);
  const observer = f.join(3);
  const firstToken = f.token(first, 30);
  assert.equal(f.input.approve(first, firstToken), true);
  assert.equal(f.input.move(first, 1, f.point(10, 10)), true);
  const pendingSecond = f.token(second, 40);
  assert.equal(f.input.demoteAll(), true);
  assert.ok([...f.readers.values()].every(reader => reader.snapshot().cause === null));
  assert.ok(f.input.propose(observer));
  assert.ok(f.input.propose(second));
  assert.equal(f.input.canControl(first), false);
  assert.equal(f.input.canControl(second), false);
  assert.equal(f.input.move(first, 2, f.point(11, 11)), false);
  assert.equal(f.input.canvas().deliveries, 1);
  assert.equal(f.input.approve(first, firstToken), false);
  assert.equal(f.input.approve(second, pendingSecond), false);
  assert.equal(f.input.history().at(-1).event, "revoked");
  assert.ok(f.input.timeline(first).some(event =>
    event.kind === "transition" && event.to === null && event.result === "revoked"));
  assert.equal(f.input.approve(second, f.token(second, 50)), true);
  assert.equal(f.input.move(second, 1, f.point(12, 12)), true);
  assert.deepEqual(f.input.canvas().pointer, { x: 12, y: 12 });
  assert.equal(f.input.canvas().deliveries, 2);
});

for (const race of ["revoked", "expired", "transfer"]) {
  test(`${race} during authority lookup blocks delivery`, () => {
    let armed = false;
    const f = fixture({
      lookup(viewer, context) {
        if (!armed || viewer !== 1) return;
        armed = false;
        if (race === "revoked") context.local.remove(owner, "revoked");
        else if (race === "expired") f.setTime(20);
        else context.input.approve(peer, pending);
      },
    });
    const owner = f.join(1);
    const peer = f.join(2);
    assert.equal(f.input.approve(owner, f.token(owner)), true);
    const pending = f.token(peer);
    armed = true;
    assert.equal(f.input.move(owner, 1, f.point(8, 9)), false);
    assert.equal(f.input.canvas().deliveries, 0);
    assert.ok(!f.input.timeline(owner).some(event =>
      event.kind === "admission" && event.result === "authorized"));
    if (race === "transfer") assert.equal(f.input.canControl(peer), false);
  });
}
