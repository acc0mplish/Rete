import assert from "node:assert/strict";
import { test } from "node:test";
import { readDisplayMessage } from "../src/lib/room-display-channel.ts";
import type { RoomDisplayMessage } from "../src/lib/room-display-channel.ts";
import { openRoomDisplay } from "../src/lib/room-display-owner.ts";
import { ROOM_GATE_KEYS } from "../src/lib/room-gates.ts";
import type { RoomMembership } from "../src/lib/room-gates.ts";

const gates = {
  includedInBuild: true, enabled: true, organizationAllows: true,
  entitled: true, supportsViewOnly: true,
};

class PortFixture extends EventTarget {
  messages: RoomDisplayMessage[] = [];
  onmessage: ((event: MessageEvent) => void) | null = null;
  onmessageerror: (() => void) | null = null;
  closed = false;

  get port() { return this as unknown as MessagePort; }

  postMessage(message: RoomDisplayMessage) {
    assert.equal(this.closed, false);
    this.messages.push(structuredClone(message));
  }

  close() { this.closed = true; }

  receive(data: unknown) {
    this.onmessage?.(new MessageEvent("message", { data: structuredClone(data) }));
  }

  read(membership: RoomMembership, after: number) {
    this.receive({ kind: "read", membership, after });
  }
}

test("explicit opt-in and each of the five profile gates are required and loss ends viewing", () => {
  assert.equal(openRoomDisplay(false, gates), undefined);
  for (const key of ROOM_GATE_KEYS) {
    const denied = { ...gates, [key]: false };
    assert.equal(openRoomDisplay(true, denied), undefined, key);
    const owner = openRoomDisplay(true, gates)!;
    const viewer = new PortFixture();
    const membership = owner.attach(1, viewer.port)!;
    viewer.read(membership, 0);
    assert.equal(owner.publish(), true);
    owner.updateGates(denied);
    owner.updateGates(gates);
    assert.deepEqual(viewer.messages.at(-1), { kind: "end", membership, reason: "gate-denied" }, key);
    assert.equal(viewer.closed, true);
    assert.equal(owner.snapshot(1), undefined);
    assert.equal(owner.attach(1, new PortFixture().port), undefined);
    assert.equal(owner.publish(), false);
  }
});

test("first read gets the same frame before or after publish across three viewers", () => {
  const owner = openRoomDisplay(true, gates)!;
  const first = new PortFixture();
  const second = new PortFixture();
  const third = new PortFixture();
  const firstMember = owner.attach(1, first.port)!;
  const secondMember = owner.attach(2, second.port)!;
  const thirdMember = owner.attach(3, third.port)!;

  first.read(firstMember, 0);
  second.read(secondMember, 0);
  assert.equal(owner.publish(), true);
  assert.deepEqual(third.messages, []);
  assert.equal(owner.snapshot(3)?.pending, 1);
  third.read(thirdMember, 0);

  for (const [viewer, membership] of [
    [first, firstMember], [second, secondMember], [third, thirdMember],
  ] as const) {
    const expected = {
      kind: "frame", membership, frame: { sequence: 1, column: 0, row: 0 },
    };
    assert.deepEqual(viewer.messages, [expected]);
    assert.deepEqual(readDisplayMessage(viewer.messages[0], membership, 0), expected);
    assert.equal(owner.snapshot(membership.viewer)?.pending, 0);
  }
});

test("fanout requires credit from the current scoped port and bounds a slow reader", () => {
  const owner = openRoomDisplay(true, gates)!;
  const fast = new PortFixture();
  const slow = new PortFixture();
  const first = owner.attach(1, fast.port)!;
  const second = owner.attach(2, slow.port)!;
  assert.equal(owner.attach(3, fast.port), undefined);
  fast.read(second, 0);
  fast.receive({ kind: "read", membership: { ...first, scope: "control" }, after: 0 });
  fast.receive({ kind: "input", membership: first });
  owner.publish();
  assert.deepEqual(fast.messages, []);
  fast.read(first, 0);
  for (let sequence = 2; sequence <= 7; sequence++) {
    fast.read(first, sequence - 1);
    owner.publish();
    fast.read(first, sequence - 1);
    assert.equal(fast.messages.length, sequence);
    assert.equal(owner.snapshot(1)?.pending, 0);
  }
  assert.deepEqual(owner.snapshot(2), { cause: null, pending: 2, dropped: 5 });
  assert.deepEqual(slow.messages, []);
  slow.read(second, 0);
  assert.deepEqual(slow.messages[0], {
    kind: "frame", membership: second, frame: { sequence: 6, column: 5, row: 0 },
  });
  owner.close();
  assert.deepEqual(slow.messages.at(-1), { kind: "end", membership: second, reason: "host-closed" });
});

test("replacement invalidates the old generation and reports lifecycle reasons", () => {
  const owner = openRoomDisplay(true, gates)!;
  const old = new PortFixture();
  const first = owner.attach(1, old.port)!;
  old.read(first, 0);
  owner.publish();
  const next = new PortFixture();
  const replacement = owner.attach(1, next.port)!;
  assert.ok(replacement.generation > first.generation);
  assert.deepEqual(old.messages.at(-1), { kind: "end", membership: first, reason: "replaced" });
  assert.equal(readDisplayMessage(old.messages[0], replacement, 0), undefined);
  assert.equal(owner.revoke(first), false);
  next.read(first, 0);
  owner.publish();
  assert.deepEqual(next.messages, []);
  next.read(replacement, 0);
  const frame = next.messages[0];
  assert.equal(frame.kind, "frame");
  assert.deepEqual(readDisplayMessage(frame, replacement, 0), frame);
  assert.equal(readDisplayMessage(frame, replacement, 2), undefined);
  assert.equal(readDisplayMessage({ ...frame, frame: { sequence: 2, column: 3, row: 0 } },
    replacement, 0), undefined);
  assert.equal(owner.revoke(replacement), true);
  assert.deepEqual(next.messages.at(-1), { kind: "end", membership: replacement, reason: "revoked" });

  const departing = new PortFixture();
  const member = owner.attach(2, departing.port)!;
  departing.receive({ kind: "disconnect", membership: member });
  assert.deepEqual(departing.messages, [{ kind: "end", membership: member, reason: "disconnected" }]);
  assert.equal(owner.snapshot(2), undefined);
});
