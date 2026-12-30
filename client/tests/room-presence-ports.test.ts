import assert from "node:assert/strict";
import { test } from "node:test";
import { openLocalRoomPresenceStream, openRoomPresenceViewer } from "../src/lib/room-presence-stream.ts";

const gates = {
  includedInBuild: true, enabled: true, organizationAllows: true, entitled: true, supportsViewOnly: true,
};

function pair() {
  const cursor = new MessageChannel();
  const control = new MessageChannel();
  return {
    host: { cursor: cursor.port1, control: control.port1 },
    remote: { cursor: cursor.port2, control: control.port2 },
  };
}

function link() {
  const room = openLocalRoomPresenceStream(true, gates)!;
  const reader = room.invite(1, "view-only")!;
  const { host, remote } = pair();
  const viewer = openRoomPresenceViewer(remote, reader);
  assert.ok(room.attach(reader, host));
  return { room, reader, host, remote, viewer, close() { viewer.withdraw(); room.close(); } };
}

test("both roles reserve ports together across rooms, without damaging the first user", async t => {
  const a = link();
  t.after(a.close);
  const other = openLocalRoomPresenceStream(true, gates)!;
  t.after(other.close);
  const member = other.invite(2, "view-only")!;
  const fresh = pair();
  assert.equal(other.attach(member, { ...fresh.host, cursor: fresh.host.control }), false);
  for (const port of [...Object.values(a.host), ...Object.values(a.remote)]) {
    for (const role of ["cursor", "control"]) {
      assert.equal(other.attach(member, { ...fresh.host, [role]: port }), false);
      assert.throws(() => openRoomPresenceViewer({ ...fresh.remote, [role]: port }, member), /already used/);
    }
  }
  const second = openRoomPresenceViewer(fresh.remote, member);
  t.after(second.withdraw);
  assert.ok(other.attach(member, fresh.host));
  await new Promise<void>(resolve => a.viewer.subscribe(() => resolve()));
  assert.equal(a.viewer.snapshot().participants.length, 1);
  a.close();
  assert.throws(() => openRoomPresenceViewer(a.host, a.reader), /already used/);
});

for (const end of ["host", "remote"] as const) {
  for (const role of ["cursor", "control"] as const) {
    test(`abrupt ${end} ${role} detach clears both sides`, { timeout: 6500 }, async t => {
      const a = link();
      t.after(a.close);
      await new Promise<void>(resolve => a.viewer.subscribe(() => resolve()));
      const stopped = new Promise<void>(resolve => a.viewer.subscribe(() => {
        if (a.viewer.snapshot().cause) resolve();
      }));
      const removed = new Promise<void>(resolve => a.room.subscribe(() => {
        if (a.reader.snapshot().cause) resolve();
      }));
      a[end][role].close();
      await Promise.all([stopped, removed]);
      assert.equal(a.reader.snapshot().cause, "disconnected");
      assert.deepEqual(a.room.hostSnapshot().participants, []);
      assert.deepEqual(a.viewer.snapshot(), {
        cause: "disconnected", participants: [], cursors: [], annotations: [],
      });
    });
  }
}

test("a failed observer leaves both ports healthy across two watchdog cycles", { timeout: 5000 }, async t => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const a = link();
  t.after(a.close);
  function message(port: MessagePort, kind: string) {
    return new Promise<void>(resolve => {
      function receive({ data }: MessageEvent) {
        if (data?.kind !== kind) return;
        port.removeEventListener("message", receive);
        resolve();
      }
      port.addEventListener("message", receive);
    });
  }
  await message(a.remote.control, "state");
  const seen: number[] = [];
  a.viewer.subscribe(() => { throw new Error("observer"); });
  a.viewer.subscribe(() => {
    const cursor = a.viewer.snapshot().cursors[0];
    if (cursor) seen.push(cursor.sequence);
  });
  const ports = [...Object.values(a.host), ...Object.values(a.remote)];
  for (const sequence of [1, 2]) {
    const ack = message(a.host.cursor, "ack");
    assert.ok(a.room.updateCursor(a.reader.membership, sequence, { x: 0, y: 0 }));
    await ack;
    const replies = ports.map(port => message(port, "pong"));
    t.mock.timers.tick(2000);
    assert.equal(a.reader.snapshot().cause, null);
    await Promise.all(replies);
    assert.equal(a.viewer.snapshot().cause, null);
  }
  assert.deepEqual(seen, [1, 2]);
});

test("silent cursor loss expires both sides and old timers cannot remove a replacement", t => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const cleared = t.mock.method(globalThis, "clearInterval");
  const a = link();
  t.after(a.close);
  a.remote.cursor.postMessage = () => {};
  a.viewer.updateCursor({ x: 0, y: 0 });
  t.mock.timers.tick(2000);
  t.mock.timers.tick(2000);
  assert.equal(a.viewer.snapshot().cause, "disconnected");
  assert.equal(a.reader.snapshot().cause, "disconnected");
  assert.equal(cleared.mock.callCount(), 2);
  const next = a.room.invite(1, "view-only")!;
  t.mock.timers.tick(8000);
  assert.equal(next.snapshot().cause, null);
  assert.notEqual(next.membership.generation, a.reader.membership.generation);
});

test("crossed rooms release both reservations without consuming either invitation", { timeout: 6500 }, async t => {
  const rooms = [openLocalRoomPresenceStream(true, gates)!, openLocalRoomPresenceStream(true, gates)!];
  const readers = rooms.map(room => room.invite(1, "view-only")!);
  const pairs = rooms.map(pair);
  t.after(() => rooms.forEach(room => room.close()));
  const failed = pairs.map(({ remote }, i) => openRoomPresenceViewer(remote, readers[1 - i]!));
  const disconnected = failed.map(viewer => new Promise<void>(resolve => {
    viewer.subscribe(() => { if (viewer.snapshot().cause) resolve(); });
  }));
  rooms.forEach((room, i) => assert.ok(room.attach(readers[i]!, pairs[i]!.host)));
  await Promise.all(disconnected);
  for (const [i, room] of rooms.entries()) {
    const reader = readers[i]!;
    failed[i]!.withdraw();
    assert.equal(reader.snapshot().cause, null);
    for (const port of [...Object.values(pairs[i]!.host), ...Object.values(pairs[i]!.remote)]) {
      assert.equal(port.onmessage, null);
    }
    const fresh = pair();
    const viewer = openRoomPresenceViewer(fresh.remote, reader);
    assert.ok(room.attach(reader, fresh.host));
    await new Promise<void>(resolve => viewer.subscribe(resolve));
    assert.equal(viewer.snapshot().participants.length, 1);
    viewer.withdraw();
  }
});

for (const side of ["host", "viewer"]) test(`looped heartbeats cannot extend the ${side} handshake`, { timeout: 5000 }, async t => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const room = openLocalRoomPresenceStream(true, gates)!;
  t.after(room.close);
  const reader = room.invite(1, "view-only")!;
  const { port1, port2 } = new MessageChannel();
  const ports = { cursor: port1, control: port2 };
  if (side === "host") assert.ok(room.attach(reader, ports));
  else t.after(openRoomPresenceViewer(ports, reader).withdraw);
  const replies = [port1, port2].map(port => new Promise<void>(resolve => {
    function receive({ data }: MessageEvent) {
      if (data?.kind !== "pong") return;
      port.removeEventListener("message", receive);
      resolve();
    }
    port.addEventListener("message", receive);
  }));
  t.mock.timers.tick(2000);
  await Promise.all(replies);
  t.mock.timers.tick(2000);
  assert.equal(reader.snapshot().cause, "disconnected");
  assert.deepEqual(room.hostSnapshot().participants, []);
  assert.equal(port1.onmessage, null);
  assert.equal(port2.onmessage, null);
  const next = room.invite(1, "view-only")!;
  const fresh = pair();
  const viewer = openRoomPresenceViewer(fresh.remote, next);
  assert.ok(room.attach(next, fresh.host));
  await new Promise<void>(resolve => viewer.subscribe(resolve));
  assert.equal(viewer.snapshot().participants.length, 1);
  viewer.withdraw();
});

test("closing a crossed viewer before bind preserves both readers", async t => {
  const a = openLocalRoomPresenceStream(true, gates)!;
  const b = openLocalRoomPresenceStream(true, gates)!;
  t.after(() => { a.close(); b.close(); });
  const first = a.invite(1, "view-only")!, second = b.invite(1, "view-only")!;
  const { host, remote } = pair();
  assert.ok(a.attach(first, host));
  const closed = new Promise<void>(resolve => host.control.addEventListener("close", () => resolve(), { once: true }));
  openRoomPresenceViewer(remote, second).withdraw();
  await closed;
  assert.equal(first.snapshot().cause, null);
  assert.equal(second.snapshot().cause, null);
  assert.equal(host.cursor.onmessage, null);
});
