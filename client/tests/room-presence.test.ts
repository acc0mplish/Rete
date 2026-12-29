import assert from "node:assert/strict";
import { test } from "node:test";
import { projectRoomPoint } from "../src/lib/room-cursors.ts";
import { ROOM_GATE_KEYS } from "../src/lib/room-gates.ts";
import { openLocalRoomPresence } from "../src/lib/room-presence.ts";

const gates = {
  includedInBuild: true, enabled: true, organizationAllows: true,
  entitled: true, supportsViewOnly: true,
};
const point = { x: 0.25, y: 0.5 };

test("presence requires explicit opt-in and all five gates", () => {
  assert.equal(openLocalRoomPresence(false, gates), undefined);
  for (const gate of ROOM_GATE_KEYS) {
    const denied = { ...gates, [gate]: false };
    assert.equal(openLocalRoomPresence(true, denied), undefined);
    const room = openLocalRoomPresence(true, gates)!;
    const { membership } = room.invite(1, "view-only")!;
    assert.equal(room.updateCursor(membership, 1, point), true);
    assert.ok(room.annotate(membership, point, point));
    room.updateGates(denied);
    room.updateGates(gates);
    assert.deepEqual(room.hostSnapshot(), { cause: "gate-denied", participants: [], cursors: [], annotations: [] });
    assert.equal(room.updateCursor(membership, 2, point), false);
    assert.equal(room.annotate(membership, point, point), undefined);
    assert.equal(room.eraseAsHost(1), false);
    assert.equal(room.invite(1, "view-only"), undefined);
  }
});

test("claims must be the active room's exact membership", () => {
  const room = openLocalRoomPresence(true, gates)!;
  const old = room.invite(1, "view-only")!;
  const foreign = openLocalRoomPresence(true, gates)!.invite(1, "view-only")!;
  const peer = room.invite(2, "view-only")!;
  assert.equal(room.invite(1, "control"), undefined);
  assert.equal(room.updateCursor(old.membership, 1, point), true);
  assert.equal(room.updateCursor(peer.membership, 1, point), true);
  for (const claim of [null, { ...old.membership }, foreign.membership]) {
    assert.equal(room.updateCursor(claim, 2, point), false);
    assert.equal(room.remove(claim, "revoked"), false);
  }
  const replacement = room.invite(1, "view-only")!;
  assert.equal(old.snapshot().cause, "replaced");
  assert.ok(replacement.membership.generation > old.membership.generation);
  assert.equal(room.updateCursor(old.membership, 2, point), false);
  assert.deepEqual(room.hostSnapshot().cursors.map(cursor => cursor.author), [{ viewer: 2, generation: peer.membership.generation }]);
  assert.equal(room.updateCursor(replacement.membership, 1, point), true);
});

test("cursor flood keeps one sample per viewer and control takes effect synchronously", () => {
  const room = openLocalRoomPresence(true, gates)!;
  const a = room.invite(1, "view-only")!.membership;
  const b = room.invite(2, "view-only")!.membership;
  const sample = { x: -1, y: 2 };
  assert.equal(room.updateCursor(b, 1, point), true);
  for (let seq = 1; seq <= 10_000; seq++) assert.equal(room.updateCursor(a, seq, sample), true);
  sample.y = 0;
  assert.equal(room.updateCursor(a, 10_001, { x: Infinity, y: 0 }), false);
  assert.equal(room.updateCursor(a, 10_000, point), false);
  assert.equal(room.updateCursor(a, 9_999, point), false);
  assert.equal(room.hostSnapshot().cursors.length, 2);
  assert.deepEqual(room.hostSnapshot().cursors.find(cursor => cursor.author.viewer === a.viewer), {
    author: { viewer: 1, generation: a.generation }, position: { x: 0, y: 1 }, sequence: 10_000,
  });
  assert.equal(room.remove(a, "revoked"), true);
  assert.equal(room.updateCursor(a, 10_001, point), false);
  assert.deepEqual(room.hostSnapshot().participants, [{ viewer: 2, generation: b.generation }]);
  assert.deepEqual(room.hostSnapshot().cursors.map(cursor => cursor.author), [{ viewer: 2, generation: b.generation }]);
  assert.equal(room.remove(b, "disconnected"), true);
  assert.deepEqual(room.hostSnapshot().cursors, []);
  room.close();
  assert.equal(room.hostSnapshot().cause, "host-closed");
  assert.equal(room.updateCursor(b, 2, point), false);
  assert.equal(room.invite(2, "view-only"), undefined);
});

test("revoked perspectives lose peer data until a fresh registration is used", () => {
  const room = openLocalRoomPresence(true, gates)!;
  const old = room.invite(1, "view-only")!.membership;
  const peer = room.invite(2, "view-only")!.membership;
  assert.ok(room.updateCursor(peer, 1, point));
  assert.ok(room.annotate(peer, point, point));
  assert.deepEqual(room.snapshot(old), room.hostSnapshot());
  assert.ok(room.remove(old, "revoked"));
  const denied = { cause: "revoked", participants: [], cursors: [], annotations: [] };
  assert.deepEqual(room.snapshot(old), denied);
  const next = room.invite(1, "view-only")!.membership;
  for (const claim of [old, { ...next }, undefined, "host"]) {
    assert.deepEqual(room.snapshot(claim), denied);
  }
  assert.deepEqual(room.snapshot(next), room.hostSnapshot());
  assert.equal(room.snapshot(next).cursors.length, 1);
  assert.equal(room.snapshot(next).annotations.length, 1);
});

test("cursor getters cannot reinsert removed members or overwrite newer samples", () => {
  const room = openLocalRoomPresence(true, gates)!;
  const author = room.invite(1, "view-only")!.membership;
  assert.equal(room.updateCursor(author, 1, {
    get x() { room.updateCursor(author, 2, point); return 0; }, y: 0,
  }), false);
  assert.equal(room.hostSnapshot().cursors[0]?.sequence, 2);
  let reads = 0;
  assert.equal(room.updateCursor(author, 3, {
    x: 0, get y() { reads++; room.remove(author, "revoked"); return 0; },
  }), false);
  assert.equal(reads, 1);
  assert.deepEqual(room.hostSnapshot().cursors, []);
});

test("normalized coordinates project against the current screen size and zoom", () => {
  assert.deepEqual(projectRoomPoint(point, 320, 200, 1), { x: 80, y: 100 });
  assert.deepEqual(projectRoomPoint(point, 160, 100, 1.5), { x: 60, y: 75 });
});

test("an unreadable gate clears presence and notifies every subscriber", () => {
  const room = openLocalRoomPresence(true, gates)!;
  const reader = room.invite(1, "view-only")!;
  const member = reader.membership;
  assert.ok(room.updateCursor(member, 1, point));
  assert.ok(room.annotate(member, point, point));
  const calls: number[] = [];
  room.subscribe(() => { calls.push(1); throw new Error("listener"); });
  room.subscribe(() => { calls.push(2); });
  room.updateGates({ ...gates, get enabled(): boolean { throw new Error("offline"); } });
  assert.deepEqual(calls, [1, 2]);
  assert.equal(reader.snapshot().cause, "gate-denied");
  assert.deepEqual(room.hostSnapshot(), { cause: "gate-denied", participants: [], cursors: [], annotations: [] });
  assert.equal(room.updateCursor(member, 2, point), false);
  assert.equal(room.annotate(member, point, point), undefined);
  assert.equal(room.invite(2, "view-only"), undefined);
});
