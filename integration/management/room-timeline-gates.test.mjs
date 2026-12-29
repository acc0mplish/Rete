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
  let beforeLookup, beforeClock;
  const local = openLocalRoom(true, gates);
  const readers = [undefined, local.invite(1, "view-only"), local.invite(2, "view-only")];
  const control = openSyntheticRoomControl({
    hostOptIn: true, gates, hostApprovalKey: host.publicKey, clock() {
      beforeClock?.();
      if (now === null) throw new Error("clock unavailable");
      return now;
    },
    trustedReader(viewer) {
      if (viewer === 2) beforeLookup?.();
      return readers[viewer];
    },
  });
  const owner = control.join(readers[1]);
  const peer = control.join(readers[2]);
  function token(member) {
    return signRoomApproval(host.privateKey, { ...control.propose(member), expiresAt: 20 });
  }
  const grant = token(owner);
  assert.equal(control.approve(owner, grant), true);
  return { control, local, owner, peer, token, readers, advance: (time = 20) => { now = time; },
    onClock: action => { beforeClock = action; },
    onLookup: action => { beforeLookup = action; } };
}

for (const gate of Object.keys(gates)) {
  for (const boundary of ["registry", "reader"]) {
    test(`${boundary} denial of ${gate} ends admission and invalidates pending approval`, () => {
      const { control, local, owner, peer, token } = fixture();
      const pending = token(peer);
      assert.equal(control.admitTestAction(owner, 1), true);
      (boundary === "registry" ? control : local).updateGates({ ...gates, [gate]: false });
      assert.equal(control.admitTestAction(owner, 2), false);
      assert.equal(control.approve(peer, pending), false);
      assert.deepEqual(control.timeline(owner).map(event => event.result),
        ["approved", "authorized", boundary === "registry" ? "gate-denied" : "reader-invalidated", "denied"]);
    });
  }
}

test("a later trusted-reader lookup can revoke the owner during admission", () => {
  const { control, local, owner, peer, token, onLookup } = fixture();
  const pending = token(peer);
  onLookup(() => {
    onLookup(undefined);
    assert.equal(local.remove(owner, "revoked"), true);
  });
  assert.equal(control.admitTestAction(owner, 1), false);
  assert.equal(control.approve(peer, pending), false);
  assert.deepEqual(control.timeline(owner).map(event => event.result),
    ["approved", "reader-invalidated", "denied"]);
});

test("the second clock sample can revoke the owner before admission", () => {
  const { control, local, owner, onClock } = fixture();
  let calls = 0;
  onClock(() => {
    if (++calls === 2) local.remove(owner, "revoked");
  });
  assert.equal(control.admitTestAction(owner, 1), false);
  assert.equal(calls, 2);
  assert.deepEqual(control.timeline(owner).map(event => event.result),
    ["approved", "reader-invalidated", "denied"]);
});

for (const sample of [2, 3]) {
  test(`clock sample ${sample} removes only trusted authority`, () => {
    const { control, owner, readers, onClock } = fixture();
    const original = readers[1];
    let calls = 0;
    onClock(() => { if (++calls === sample) delete readers[1]; });
    assert.equal(control.admitTestAction(owner, 1), false);
    assert.equal(original.snapshot().cause, null);
    assert.equal(calls, sample === 2 ? 2 : 4);
    assert.deepEqual(control.timeline(owner).map(e => e.result), ["approved", "reader-invalidated", "denied"]);
  });
}

test("authority confirmation after the second clock can reach expiry", () => {
  const { control, owner, onClock, onLookup, advance } = fixture();
  let calls = 0;
  onClock(() => { if (++calls === 2) onLookup(advance); });
  assert.equal(control.admitTestAction(owner, 1), false);
  assert.equal(calls, 4);
  assert.deepEqual(control.timeline(owner).slice(1).map(e => [e.at, e.result]),
    [[20, "expired"], [20, "denied"]]);
});

test("the signed expiry boundary precedes the denied admission", () => {
  const { control, owner, advance } = fixture();
  advance();
  assert.equal(control.admitTestAction(owner, 1), false);
  assert.deepEqual(control.timeline(owner).slice(1).map(event => [event.at, event.result]),
    [[20, "expired"], [20, "denied"]]);
});

for (const operation of ["approve", "admit"]) {
  test(`reader lookup reaching expiry blocks ${operation}`, () => {
    const { control, owner, peer, token, onLookup, advance } = fixture();
    const pending = token(peer);
    onLookup(advance);
    assert.equal(operation === "approve" ? control.approve(peer, pending) :
      control.admitTestAction(owner, 1), false);
    assert.deepEqual(control.timeline(owner).slice(1).map(e => [e.at, e.result]),
      operation === "approve" ? [[20, "expired"]] : [[20, "expired"], [20, "denied"]]);
  });
}
for (const reason of ["gate-denied", "host-closed"]) {
  test(`${reason} and later denials sample independent times`, () => {
    const { control, owner, advance } = fixture();
    advance(14);
    if (reason === "gate-denied") control.updateGates({ ...gates, enabled: false });
    else control.close();
    advance(17);
    assert.equal(control.admitTestAction(owner, 1), false);
    assert.deepEqual(control.timeline(owner).slice(1).map(e => [e.at, e.result]),
      [[14, reason], [17, "denied"]]);
  });
}
for (const time of [null, NaN, 9]) {
  test(`invalid clock after reader lookup permanently denies control (${time})`, () => {
    const { control, owner, onLookup, advance } = fixture();
    onLookup(() => advance(time));
    assert.equal(control.admitTestAction(owner, 1), false);
    advance(12);
    assert.equal(control.canControl(owner), false);
    assert.equal(control.history().at(-1).event, "clock-invalid");
  });
}

for (const time of [10, 20, NaN, 9, null]) {
  test(`final lookup sets commit time to ${time}`, () => {
    const { control, owner, onClock, onLookup, advance } = fixture();
    let samples = 0, lookups = 0;
    onClock(() => {
      if (++samples === 3) onLookup(() => { lookups++; advance(time); });
    });
    assert.equal(control.admitTestAction(owner, 1), time === 10);
    assert.equal(lookups, 1);
    assert.equal(samples, 4);
    onClock(undefined);
    onLookup(undefined);
    const rows = control.timeline(owner).slice(1);
    if (time === 10) assert.deepEqual(rows.map(e => [e.at, e.result]), [[10, "authorized"]]);
    else if (time === 20) assert.deepEqual(rows.map(e => [e.at, e.result]), [[20, "expired"], [20, "denied"]]);
    else assert.deepEqual(rows.map(e => e.result), ["clock-invalid", "denied"]);
  });
}

test("second clock replaces the resolver binding without closing the original", () => {
  const { control, owner, onClock, readers } = fixture();
  const original = readers[1];
  let calls = 0;
  onClock(() => { if (++calls === 2) readers[1] = { ...original }; });
  assert.equal(control.admitTestAction(owner, 1), false);
  assert.equal(original.snapshot().cause, null);
  assert.deepEqual(control.timeline(owner).map(e => e.result), ["approved", "reader-invalidated", "denied"]);
});

test("reentrant admission cannot author a second receipt", () => {
  const { control, owner, peer, onLookup } = fixture();
  let nested;
  onLookup(() => { nested = control.admitTestAction(peer, 7); });
  assert.equal(control.admitTestAction(owner, 1), false);
  assert.equal(nested, false);
  assert.deepEqual(control.timeline(peer), []);
  assert.deepEqual(control.timeline(owner).map(e => e.result), ["approved", "reader-unavailable", "denied"]);
});

for (const replacement of [false, true]) {
  test(`second clock invalidates the requesting peer (replace=${replacement})`, () => {
    const { control, peer, onClock, readers } = fixture();
    const original = readers[2];
    let calls = 0;
    onClock(() => { if (++calls === 2) readers[2] = replacement ? { ...original } : undefined; });
    assert.equal(control.admitTestAction(peer, 1), false);
    readers[2] = original;
    assert.equal(control.propose(peer), undefined);
    assert.deepEqual(control.timeline(peer).map(e => e.result), ["denied"]);
  });
}
