import assert from "node:assert/strict";
import { test } from "node:test";
import { ROOM_GATE_KEYS } from "../src/lib/room-gates.ts";
import { openLocalRoomPresenceStream, openRoomPresenceViewer } from "../src/lib/room-presence-stream.ts";
const gates = {
  includedInBuild: true, enabled: true, organizationAllows: true, entitled: true, supportsViewOnly: true,
};
const point = { x: 0.25, y: 0.5 };
function channel() {
  function endpoint() {
    const queue: unknown[] = [];
    return {
      queue, addEventListener() {}, removeEventListener() {},
      delivered: 0, closed: false,
      onmessage: null as ((event: { data: unknown }) => void) | null,
      close() { this.closed = true; },
      deliver() {
        assert.ok(queue.length);
        const data = queue.shift();
        if (this.closed) return;
        this.delivered++;
        this.onmessage?.({ data });
      },
    };
  }
  const host = Object.assign(endpoint(), { postMessage(data: unknown) { viewer.queue.push(structuredClone(data)); } });
  const viewer = Object.assign(endpoint(), { postMessage(data: unknown) { host.queue.push(structuredClone(data)); } });
  return { host, viewer };
}
function link(room: NonNullable<ReturnType<typeof openLocalRoomPresenceStream>>, number: 1 | 2 | 3) {
  const member = room.invite(number, "view-only")!;
  const cursor = channel(), control = channel();
  const ports = (end: "host" | "viewer") => ({
    cursor: cursor[end] as unknown as MessagePort, control: control[end] as unknown as MessagePort,
  });
  const viewer = openRoomPresenceViewer(ports("viewer"), member);
  assert.ok(room.attach(member, ports("host")));
  cursor.host.deliver();
  control.host.deliver();
  cursor.host.delivered = control.host.delivered = 0;
  control.viewer.deliver();
  return { member, cursor, control, viewer, ports };
}
test("host opt-in denies independently", () => assert.equal(openLocalRoomPresenceStream(false, gates), undefined));
for (const key of ROOM_GATE_KEYS) {
  test(`${key} denies independently at entry and clears both links during a stall`, () => {
    const denied = { ...gates, [key]: false };
    assert.equal(openLocalRoomPresenceStream(true, denied), undefined);
    const room = openLocalRoomPresenceStream(true, gates)!;
    assert.equal(room.invite(1, "control"), undefined);
    const a = link(room, 1);
    const other = openLocalRoomPresenceStream(true, gates)!.invite(1, "view-only")!;
    assert.equal(room.attach(other, a.ports("host")), false);
    assert.equal(room.attach(a.member, a.ports("host")), false);
    const unattached = room.invite(2, "view-only")!;
    assert.equal(room.attach({ ...unattached }, a.ports("host")), false);
    const b = link(room, 3);
    for (let joins = 0; joins < 2; joins++) a.control.viewer.deliver();
    assert.equal(a.viewer.snapshot().participants.length, 3);
    const claim = a.member.membership;
    assert.ok(room.annotate(claim, point, point));
    a.control.viewer.deliver();
    assert.equal(a.viewer.snapshot().annotations.length, 1);
    assert.equal(room.updateCursor(claim, 1, point), true);
    assert.equal(room.updateCursor(claim, 2, point), true);
    a.viewer.updateCursor(point);
    a.viewer.updateCursor(point);
    assert.deepEqual([a.cursor.host.queue.length, a.cursor.viewer.queue.length], [1, 1]);
    assert.equal(room.publish() && a.member.snapshot().pending > 0, true);
    const seen: unknown[] = [];
    b.viewer.subscribe(() => seen.push(b.viewer.snapshot()));
    room.updateGates(denied);
    const stopped = { cause: "gate-denied", participants: [], cursors: [], annotations: [] };
    assert.deepEqual(room.hostSnapshot(), stopped);
    assert.equal(unattached.snapshot().cause, "gate-denied");
    assert.equal(a.member.snapshot().pending, 0);
    assert.deepEqual(a.viewer.snapshot(), stopped);
    const [queuedState, stop] = b.control.viewer.queue;
    assert.deepEqual(stop, { kind: "closed", cause: "gate-denied" });
    assert.equal((queuedState as { kind: string }).kind, "state");
    assert.equal(typeof (queuedState as { binding: string }).binding, "string");
    b.control.viewer.deliver();
    assert.deepEqual(b.viewer.snapshot(), stopped);
    assert.deepEqual(seen, [stopped]);
    b.control.viewer.deliver();
    const revision = b.viewer.revision();
    b.control.viewer.queue.push(queuedState);
    b.control.viewer.deliver(); // Replayed state after the stop.
    for (const link of [a, b]) link.cursor.viewer.deliver();
    a.cursor.host.deliver();
    assert.equal(a.cursor.viewer.delivered + b.cursor.viewer.delivered + a.cursor.host.delivered, 0);
    assert.equal(a.cursor.host.queue.length + a.cursor.viewer.queue.length, 0);
    assert.equal(b.viewer.revision(), revision);
    room.updateGates(gates);
    assert.equal(room.invite(1, "view-only"), undefined);
    assert.equal(room.attach(unattached, b.ports("host")), false);
    assert.equal(room.updateCursor(claim, 3, point), false);
    assert.equal(room.publish(), false);
  });
}
test("a throwing observer cannot block cursor ACKs, control changes or final revocation", t => {
  const room = openLocalRoomPresenceStream(true, gates)!;
  t.after(() => room.close());
  const a = link(room, 1);
  const b = link(room, 2);
  a.control.viewer.deliver();
  let calls = 0;
  a.viewer.subscribe(() => { calls++; throw new Error("observer"); });
  const seen: ReturnType<typeof a.viewer.snapshot>[] = [];
  a.viewer.subscribe(() => seen.push(a.viewer.snapshot()));
  room.updateCursor(a.member.membership, 1, point);
  room.updateCursor(a.member.membership, 2, point);
  for (const token of [1, 2]) {
    a.cursor.viewer.deliver();
    assert.equal(a.cursor.host.queue.length, 1);
    assert.equal((a.cursor.host.queue[0] as { kind: string }).kind, "ack");
    assert.equal((a.cursor.host.queue[0] as { token: number }).token, token);
    a.cursor.host.deliver();
  }
  room.annotate(a.member.membership, point, point);
  a.control.viewer.deliver();
  room.updateGates({ ...gates, enabled: false });
  assert.equal(calls, 4);
  assert.deepEqual(seen.map(s => s.cursors[0]?.sequence), [1, 2, 2, undefined]);
  assert.equal(seen[2]?.annotations.length, 1);
  assert.deepEqual(seen[3], { cause: "gate-denied", participants: [], annotations: [], cursors: [] });
  assert.equal(b.viewer.snapshot().cause, "gate-denied");
});

test("bidirectional floods keep one in flight and deliver only the latest pending sample per author", t => {
  const room = openLocalRoomPresenceStream(true, gates)!;
  const a = link(room, 1);
  const b = link(room, 2);
  t.after(() => { a.viewer.withdraw(); b.viewer.withdraw(); room.close(); });
  a.control.viewer.deliver();
  for (let seq = 1; seq <= 10_000; seq++) {
    a.viewer.updateCursor({ x: seq / 10_000, y: 0 });
    room.updateCursor(b.member.membership, seq, point);
  }
  assert.equal(a.cursor.host.queue.length, 1);
  assert.equal(a.cursor.viewer.queue.length, 1);
  assert.equal(a.control.viewer.queue.length, 0);
  a.cursor.host.deliver(); // First viewer sample. Its ACK is behind one host sample.
  a.cursor.viewer.deliver(); // First host sample.
  a.cursor.viewer.deliver(); // Viewer receives ACK and sends its latest sample.
  a.cursor.host.deliver(); // Host receives ACK and sends its latest peer sample.
  a.cursor.host.deliver(); // Latest viewer sample, followed by the host's ACK.
  assert.equal(a.cursor.host.delivered, 3);
  assert.equal(room.hostSnapshot().cursors.find(c => c.author.viewer === 1)?.sequence, 10_000);
  a.cursor.viewer.deliver();
  a.cursor.host.deliver(); // ACK releases the coalesced sample for author 1.
  a.cursor.viewer.deliver(); // ACK for the viewer's latest input.
  a.cursor.viewer.deliver(); // Coalesced sample for author 1.
  a.cursor.host.deliver(); // Last ACK.
  assert.equal(a.cursor.viewer.delivered, 5);
  assert.equal(a.cursor.host.delivered, 5);
  assert.equal(a.cursor.viewer.queue.length + a.cursor.host.queue.length, 0);
  assert.deepEqual(a.viewer.snapshot().cursors.map(c => [c.author.viewer, c.sequence]), [[2, 10_000], [1, 10_000]]);
});
test("control bypasses both stalled lanes and binds actions to the port's membership", () => {
  const room = openLocalRoomPresenceStream(true, gates)!;
  const a = link(room, 1);
  const b = link(room, 2);
  a.control.viewer.deliver();
  room.annotate(b.member.membership, point, point);
  a.control.viewer.deliver();
  b.control.viewer.deliver();
  a.viewer.erase(1);
  Object.assign(a.control.host.queue[0] as object, { membership: b.member.membership });
  a.control.host.deliver();
  assert.equal(room.hostSnapshot().annotations.length, 1);
  a.viewer.annotate(point, point);
  const { binding } = a.control.host.queue[0] as { binding: string };
  Object.assign(a.control.host.queue[0] as object, { membership: b.member.membership });
  a.control.host.deliver();
  assert.equal(room.hostSnapshot().annotations[1]?.author.viewer, 1);
  a.control.viewer.deliver();
  const firstGeneration = a.member.membership.generation;
  a.cursor.viewer.postMessage({
    kind: "cursor", binding, token: 1, value: { sequence: 1, position: point, membership: b.member.membership },
  });
  a.cursor.host.deliver();
  assert.deepEqual(room.hostSnapshot().cursors.map(c => c.author.generation), [firstGeneration]);

  for (let i = 0; i < 10_000; i++) a.viewer.updateCursor(point);
  const replacement = link(room, 1);
  a.control.viewer.deliver();
  assert.equal(a.viewer.snapshot().cause, "replaced");
  assert.equal(a.cursor.host.delivered, 1);
  assert.equal(a.cursor.viewer.delivered, 0);
  assert.equal(a.cursor.host.queue.length, 1);
  a.cursor.host.deliver(); // Late old input reaches a closed endpoint.
  assert.deepEqual(room.hostSnapshot().cursors, []);
  assert.deepEqual(room.hostSnapshot().annotations.map(a => a.author.viewer), [2]);

  replacement.viewer.updateCursor(point);
  replacement.viewer.withdraw();
  replacement.control.host.deliver();
  assert.equal(replacement.cursor.host.delivered, 0);
  assert.equal(replacement.cursor.host.queue.length, 1);
  assert.equal(replacement.member.snapshot().cause, "disconnected");
  assert.equal(replacement.control.viewer.queue.length, 1);
  const withdrawn = { cause: "disconnected", participants: [], cursors: [], annotations: [] };
  replacement.control.viewer.deliver(); // The host's stop was queued after local withdrawal.
  assert.deepEqual(replacement.viewer.snapshot(), withdrawn);
  room.close();
  while (b.control.viewer.queue.length) b.control.viewer.deliver();
  assert.equal(b.viewer.snapshot().cause, "host-closed");
});
for (const early of [true, false]) test(`peer replacement fences queued cursors (cursor first=${early})`, t => {
  const room = openLocalRoomPresenceStream(true, gates)!;
  const a = link(room, 1);
  const b = link(room, 2);
  room.updateCursor(a.member.membership, 1, point);
  room.annotate(a.member.membership, point, point);
  b.control.viewer.deliver();
  const replacement = link(room, 1);
  t.after(() => { a.viewer.withdraw(); b.viewer.withdraw(); replacement.viewer.withdraw(); room.close(); });
  const check = (snapshot = b.viewer.snapshot()) => {
    const { participants, annotations, cursors } = snapshot;
    assert.ok(!participants.some(p => p.generation === a.member.membership.generation));
    assert.deepEqual([annotations, cursors], [[], []]);
  };
  const observed: ReturnType<typeof b.viewer.snapshot>[] = [];
  const stop = b.viewer.subscribe(() => observed.push(b.viewer.snapshot()));
  check();
  if (!early) b.control.viewer.deliver();
  room.updateCursor(replacement.member.membership, 1, point);
  b.cursor.viewer.deliver();
  check();
  if (early) b.control.viewer.deliver();
  stop();
  observed.forEach(check);
  b.cursor.host.deliver();
  b.cursor.viewer.deliver();
  assert.equal(b.cursor.viewer.delivered, 2);
  assert.equal(b.viewer.snapshot().cursors[0]?.author.generation, replacement.member.membership.generation);
});

for (const throws of [false, true]) test(`withdraw retires every holder synchronously (throw=${throws})`, t => {
  const room = openLocalRoomPresenceStream(true, gates)!;
  t.after(() => room.close());
  const a = link(room, 1);
  const reader = a.member;
  room.publish();
  const prior = reader.read(reader.membership)!;
  assert.ok(reader.isCurrent(prior));
  room.publish();
  room.updateCursor(reader.membership, 1, point);
  const ports = { cursor: channel().viewer, control: channel().viewer } as unknown as Parameters<typeof openRoomPresenceViewer>[0];
  function retired() {
    assert.throws(() => openRoomPresenceViewer(ports, reader), /already used/);
    assert.equal(reader.snapshot().pending, 0);
    assert.equal(reader.isCurrent(prior), false);
    assert.equal(reader.read(reader.membership), undefined);
    assert.equal(room.snapshot(reader.membership).participants.length, 0);
    assert.deepEqual(a.viewer.snapshot(), { cause: "disconnected", participants: [], annotations: [], cursors: [] });
  }
  let sent = false;
  a.control.viewer.postMessage = () => {
    sent = reader.snapshot().cause === "disconnected" && !reader.isCurrent(prior);
    if (throws) throw new Error("lost");
  };
  a.viewer.withdraw();
  assert.ok(sent);
  retired();
  a.cursor.viewer.deliver();
  const replacement = link(room, 1);
  assert.notEqual(replacement.member, reader);
  assert.equal(replacement.viewer.snapshot().participants.length, 1);
  retired();
});

for (const mixed of [false, true]) {
  test(`same slot and generation cannot bind foreign ports (mixed=${mixed})`, t => {
    const a = openLocalRoomPresenceStream(true, gates)!;
    const b = openLocalRoomPresenceStream(true, gates)!;
    t.after(() => { a.close(); b.close(); });
    const first = a.invite(1, "view-only")!;
    const second = b.invite(1, "view-only")!;
    assert.deepEqual(first.membership, second.membership);
    assert.notEqual(first.membership, second.membership);
    const cursor = channel(), control = channel();
    const spareCursor = channel(), spareControl = channel();
    type Pair = Parameters<typeof openRoomPresenceViewer>[0];
    const viewer = openRoomPresenceViewer({
      cursor: cursor.viewer, control: mixed ? spareControl.viewer : control.viewer,
    } as unknown as Pair, second);
    t.after(viewer.withdraw);
    if (mixed) {
      const other = openRoomPresenceViewer({
        cursor: spareCursor.viewer, control: control.viewer,
      } as unknown as Pair, first);
      t.after(other.withdraw);
    }
    const host = { cursor: cursor.host, control: control.host } as unknown as Pair;
    assert.equal(a.attach(second, host), false);
    assert.ok(a.attach(first, host));
    assert.ok(a.updateCursor(first.membership, 1, point));
    control.host.deliver();
    assert.equal(cursor.viewer.queue.length, 0);
    cursor.host.deliver();
    assert.equal(first.snapshot().cause, null);
    assert.deepEqual(viewer.snapshot().participants, []);
    assert.deepEqual(viewer.snapshot().cursors, []);
    assert.equal(cursor.viewer.queue.length, 0);
    assert.equal(second.snapshot().cause, null);
  });
}

test("foreign cursor, ACK and action frames cannot cross active links or rejoin", t => {
  const first = openLocalRoomPresenceStream(true, gates)!;
  const second = openLocalRoomPresenceStream(true, gates)!;
  t.after(() => { first.close(); second.close(); });
  const a = link(first, 1), b = link(second, 1);
  first.updateCursor(a.member.membership, 1, point);
  const frame = structuredClone(a.cursor.viewer.queue[0]);
  a.viewer.annotate(point, point);
  const action = structuredClone(a.control.host.queue[0]);
  const revision = b.viewer.revision();
  b.control.viewer.queue.push({ ...(action as object), kind: "state" });
  b.control.viewer.deliver();
  assert.equal(b.viewer.revision(), revision);
  a.cursor.viewer.deliver();
  const ack = structuredClone(a.cursor.host.queue[0]);
  b.cursor.viewer.queue.push(frame);
  b.cursor.viewer.deliver();
  assert.deepEqual(b.viewer.snapshot().cursors, []);
  b.control.host.queue.push(action);
  b.control.host.deliver();
  assert.deepEqual(second.hostSnapshot().annotations, []);
  for (const seq of [1, 2]) second.updateCursor(b.member.membership, seq, point);
  b.cursor.host.queue.push(ack);
  b.cursor.host.deliver();
  assert.equal(b.cursor.viewer.queue.length, 1);
  b.cursor.viewer.deliver();
  b.cursor.host.deliver();
  b.cursor.viewer.deliver();
  assert.equal(b.viewer.snapshot().cursors[0]?.sequence, 2);
  assert.ok(first.remove(a.member.membership, "revoked"));
  assert.equal(a.viewer.snapshot().cause, "revoked");
  const replacement = link(first, 1);
  replacement.control.host.queue.push(action);
  replacement.control.host.deliver();
  replacement.cursor.viewer.queue.push(frame);
  replacement.cursor.viewer.deliver();
  assert.deepEqual(replacement.viewer.snapshot().annotations, []);
  assert.deepEqual(replacement.viewer.snapshot().cursors, []);
});

test("activation holds reliable actions and only the latest cursor until both proofs arrive", t => {
  const room = openLocalRoomPresenceStream(true, gates)!;
  t.after(() => room.close());
  const reader = room.invite(1, "view-only")!;
  const cursor = channel(), control = channel();
  type Pair = Parameters<typeof openRoomPresenceViewer>[0];
  const viewer = openRoomPresenceViewer({
    cursor: cursor.viewer, control: control.viewer,
  } as unknown as Pair, reader);
  assert.ok(room.attach(reader, { cursor: cursor.host, control: control.host } as unknown as Pair));
  viewer.annotate(point, point);
  viewer.erase(1);
  for (let i = 0; i < 1000; i++) viewer.updateCursor(point);
  cursor.host.deliver();
  assert.deepEqual(viewer.snapshot().participants, []);
  assert.equal(cursor.host.queue.length, 0);
  assert.equal(control.host.queue.length, 1);
  control.host.deliver();
  assert.equal(cursor.host.queue.length, 1);
  assert.equal(control.host.queue.length, 2);
  control.host.deliver();
  assert.equal(room.hostSnapshot().annotations.length, 1);
  control.host.deliver();
  assert.equal(room.hostSnapshot().annotations.length, 0);
  cursor.host.deliver();
  assert.equal(room.hostSnapshot().cursors[0]?.sequence, 1000);
});
