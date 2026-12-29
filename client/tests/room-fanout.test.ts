import assert from "node:assert/strict";
import { test } from "node:test";
import { ROOM_QUEUE_LIMIT } from "../src/lib/room-fanout.ts";
import { openLocalRoom } from "../src/lib/room.ts";

const gates = {
  includedInBuild: true, enabled: true, organizationAllows: true,
  entitled: true, supportsViewOnly: true,
};

test("three viewers share generated shapes with independent bounded queues", () => {
  const room = openLocalRoom(true, gates)!;
  assert.ok(room);
  assert.equal(room.publish(), false);
  const [slow, fast, other] = ([1, 2, 3] as const).map(viewer => room.invite(viewer, "view-only")!);
  for (let sequence = 1; sequence <= 32; sequence++) {
    assert.equal(room.publish(), true);
    const first = fast.read(fast.membership);
    const second = other.read(other.membership);
    assert.ok(first && second);
    const tile = (sequence - 1) % 24;
    assert.deepEqual(first.frame, { sequence, column: tile % 6, row: Math.floor(tile / 6) });
    assert.equal(first.frame, second.frame);
    assert.ok(Object.isFrozen(first.frame));
    assert.ok(Object.isFrozen(first));
    assert.equal(fast.isCurrent(first), true);
    assert.equal(fast.isCurrent(second), false);
    assert.deepEqual(fast.snapshot(), { cause: null, pending: 0, dropped: 0 });
    assert.deepEqual(other.snapshot(), fast.snapshot());
    assert.deepEqual(slow.snapshot(), {
      cause: null, pending: Math.min(sequence, ROOM_QUEUE_LIMIT), dropped: Math.max(0, sequence - ROOM_QUEUE_LIMIT),
    });
  }

  const oldestRetained = slow.read(slow.membership);
  const newest = slow.read(slow.membership);
  assert.ok(oldestRetained && newest);
  assert.equal(oldestRetained.frame.sequence, 31);
  assert.equal(newest.frame.sequence, 32);
  assert.equal(slow.read(slow.membership), undefined);
  assert.equal(slow.isCurrent(oldestRetained), false);
  assert.equal(slow.isCurrent(newest), true);
});
