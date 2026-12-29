import assert from "node:assert/strict";
import { test } from "node:test";
import { openLocalRoom } from "../src/lib/room.ts";

const gates = {
  includedInBuild: true, enabled: true, organizationAllows: true,
  entitled: true, supportsViewOnly: true,
};

for (const cause of ["revoked", "disconnected", "replaced", "host-closed", "gate-denied"] as const) {
  test(`room discards unread and invalidates delayed deliveries on ${cause}`, () => {
    const room = openLocalRoom(true, gates)!;
    const old = room.invite(1, "view-only")!;
    const peer = room.invite(2, "view-only")!;
    assert.equal(room.publish(), true);
    const delayed = old.read(old.membership);
    assert.ok(delayed);
    assert.equal(old.isCurrent(delayed), true);
    assert.equal(room.publish(), true);
    assert.equal(old.snapshot().pending, 1);

    const terminal = cause === "host-closed" || cause === "gate-denied";
    const replacement = cause === "replaced" ? room.invite(1, "view-only") : undefined;
    if (cause === "revoked" || cause === "disconnected") assert.equal(room.remove(old.membership, cause), true);
    if (cause === "host-closed") room.close();
    if (cause === "gate-denied") room.updateGates({ ...gates, enabled: false });

    assert.equal(old.snapshot().cause, cause);
    assert.equal(old.snapshot().pending, 0);
    assert.equal(old.read(old.membership), undefined);
    assert.equal(old.isCurrent(delayed), false);

    if (terminal) {
      assert.equal(room.closeCause(), cause);
      assert.equal(peer.snapshot().cause, cause);
      assert.equal(peer.snapshot().pending, 0);
      room.updateGates(gates);
      room.close();
      assert.equal(room.closeCause(), cause);
      assert.equal(room.invite(1, "view-only"), undefined);
      assert.equal(room.publish(), false);
    } else {
      assert.equal(room.closeCause(), null);
      assert.equal(peer.read(peer.membership)?.frame.sequence, 1);
      assert.equal(peer.read(peer.membership)?.frame.sequence, 2);
      const next = replacement ?? room.invite(1, "view-only")!;
      assert.notEqual(next.membership.generation, old.membership.generation);
      assert.equal(next.read(next.membership), undefined);
      assert.equal(next.isCurrent(delayed), false);
      assert.equal(room.remove(old.membership, "revoked"), false);
      assert.equal(room.publish(), true);
      assert.equal(next.read(next.membership)?.frame.sequence, 3);
      room.close();
      assert.equal(old.snapshot().cause, cause);
    }
  });
}
