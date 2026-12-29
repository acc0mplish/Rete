import assert from "node:assert/strict";
import { test } from "node:test";
import { openLocalRoomPresence } from "../src/lib/room-presence.ts";

const gates = {
  includedInBuild: true, enabled: true, organizationAllows: true,
  entitled: true, supportsViewOnly: true,
};
const start = { x: 0.2, y: 0.3 };
const end = { x: 0.4, y: 0.5 };

test("only the author and host erase annotations and audit stores author and result", () => {
  const room = openLocalRoomPresence(true, gates)!;
  const a = room.invite(1, "view-only")!.membership;
  const b = room.invite(2, "view-only")!.membership;
  const foreign = openLocalRoomPresence(true, gates)!.invite(1, "view-only")!.membership;
  const id = room.annotate(a, start, end)!;
  assert.deepEqual(room.hostSnapshot().annotations, [{ id, author: { viewer: 1, generation: a.generation }, from: start, to: end }]);
  assert.equal(room.annotate(foreign, start, end), undefined);
  assert.equal(room.erase({ ...a }, id), false);
  assert.equal(room.erase(b, id), false);
  assert.equal(room.erase("host", id), false);
  assert.equal(room.erase(a, id), true);
  const peerId = room.annotate(b, start, end)!;
  assert.ok(peerId > id);
  assert.equal(room.eraseAsHost(peerId), true);
  assert.deepEqual(room.hostSnapshot().annotations, []);
  assert.deepEqual(room.audit(), [
    { author: 1, result: "added" },
    { author: null, result: "denied" },
    { author: null, result: "denied" },
    { author: 2, result: "denied" },
    { author: null, result: "denied" },
    { author: 1, result: "erased" },
    { author: 2, result: "added" },
    { author: "host", result: "erased" },
  ]);
});

test("point getters cannot append marks after replacement or closure", () => {
  const room = openLocalRoomPresence(true, gates)!;
  const author = room.invite(1, "view-only")!.membership;
  let reads = 0;
  const shared = { get x() { reads++; room.invite(1, "view-only"); return 0; }, y: 0 };
  assert.equal(room.annotate(author, shared, shared), undefined);
  assert.equal(reads, 1);
  const next = room.invite(1, "view-only")!.membership;
  assert.equal(room.annotate(next, start, {
    x: 0, get y() { room.close(); return 0; },
  }), undefined);
  assert.deepEqual(room.hostSnapshot().annotations, []);
  assert.deepEqual(room.audit().map(event => event.result), ["denied", "denied"]);
});

for (const cause of ["replaced", "revoked", "disconnected", "host-closed"] as const) {
  test(`annotation cleanup is immediate on ${cause}`, () => {
    const room = openLocalRoomPresence(true, gates)!;
    const a = room.invite(1, "view-only")!.membership;
    const b = room.invite(2, "view-only")!.membership;
    assert.equal(room.annotate(a, { x: NaN, y: 0 }, end), undefined);
    const id = room.annotate(a, start, end)!;
    const peerId = room.annotate(b, start, end)!;
    const replacement = cause === "replaced" ? room.invite(1, "view-only") : undefined;
    if (cause === "revoked" || cause === "disconnected") assert.equal(room.remove(a, cause), true);
    if (cause === "host-closed") room.close();
    assert.equal(room.annotate(a, start, end), undefined);
    assert.equal(room.erase(a, id), false);
    assert.deepEqual(room.hostSnapshot().annotations.map(item => item.id), cause === "host-closed" ? [] : [peerId]);
    if (replacement) {
      assert.equal(room.erase(replacement.membership, peerId), false);
      assert.ok(room.annotate(replacement.membership, start, end)! > peerId);
    }
  });
}
