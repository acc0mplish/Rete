import assert from "node:assert/strict";
import { test } from "node:test";
import { openLocalRoomPresence } from "../src/lib/room-presence.ts";

const gates = {
  includedInBuild: true, enabled: true, organizationAllows: true,
  entitled: true, supportsViewOnly: true,
};
const point = { x: 0, y: 1 };

test("a throwing subscriber cannot leave revoked membership visible", () => {
  const room = openLocalRoomPresence(true, gates)!;
  const member = room.invite(1, "view-only")!.membership;
  assert.ok(room.updateCursor(member, 1, point));
  let display = room.hostSnapshot();
  assert.equal(display.participants.length, 1);
  room.subscribe(() => { throw new Error("subscriber failed"); });
  room.subscribe(() => { display = room.hostSnapshot(); });
  assert.equal(room.remove(member, "revoked"), true);
  assert.deepEqual(display.participants, []);
  assert.deepEqual(display.cursors, []);
});

test("peer and host displays cannot authorize reads, writes or removal across generations", () => {
  const room = openLocalRoomPresence(true, gates)!;
  const observer = room.invite(1, "view-only")!.membership;
  const peer = room.invite(2, "view-only")!;
  assert.ok(room.updateCursor(peer.membership, 1, point));
  const id = room.annotate(peer.membership, point, point)!;
  assert.ok(room.publish());
  const displays = [room.snapshot(observer), room.hostSnapshot()].flatMap(snapshot => [
    ...snapshot.participants, snapshot.cursors[0]!.author, snapshot.annotations[0]!.author,
  ]);

  function reject(claim: unknown, mark: number) {
    assert.equal(room.snapshot(claim).cause, "revoked");
    assert.equal(room.updateCursor(claim, 2, point), false);
    assert.equal(room.annotate(claim, point, point), undefined);
    assert.equal(room.erase(claim, mark), false);
    assert.equal(room.remove(claim, "revoked"), false);
  }

  for (const display of displays) {
    assert.deepEqual(Object.keys(display).sort(), ["generation", "viewer"]);
    assert.ok(Object.isFrozen(display));
    reject(display, id);
    assert.equal(peer.read(display as typeof peer.membership), undefined);
    reject({ ...display, scope: "view-only" }, id);
  }
  assert.ok(peer.read(peer.membership));
  const next = room.invite(2, "view-only")!.membership;
  const nextId = room.annotate(next, point, point)!;
  for (const claim of [...displays, peer.membership]) reject(claim, nextId);
  assert.equal(room.erase(observer, nextId), false);
  assert.equal(room.erase(next, nextId), true);
});

for (const cause of ["host-closed", "gate-denied"]) {
  test(`${cause} notifies reentrant cleanup subscribers exactly once`, () => {
    const room = openLocalRoomPresence(true, gates)!;
    const member = room.invite(1, "view-only")!.membership;
    room.updateCursor(member, 1, point);
    const before = room.revision();
    const calls: string[] = [];
    const reject = () => room.updateGates({ ...gates, enabled: false });
    room.subscribe(() => { calls.push("close"); room.close(); throw Error("nested close"); });
    room.subscribe(() => { calls.push("reject"); reject(); throw Error("nested rejection"); });
    room.subscribe(() => { calls.push(String(room.hostSnapshot().cause)); });
    if (cause === "host-closed") room.close();
    else reject();
    reject();
    room.close();
    assert.deepEqual(calls, ["close", "reject", cause]);
    assert.equal(room.revision(), before + 1);
    assert.deepEqual(room.hostSnapshot(), { cause, participants: [], cursors: [], annotations: [] });
  });
}
