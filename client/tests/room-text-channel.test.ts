import assert from "node:assert/strict";
import { test } from "node:test";
import { openRoomTextHost } from "../src/lib/room-text-channel.ts";
import { connectRoomTextPeer } from "../src/lib/room-text-peer.ts";
import { ROOM_GATE_KEYS } from "../src/lib/room-gates.ts";

const gates = {
  includedInBuild: true, enabled: true, organizationAllows: true,
  entitled: true, supportsViewOnly: true,
};
const approval = { syntheticOnly: true, separatelyApproved: true, ttlMs: 5 } as const;
type Peer = ReturnType<typeof connectRoomTextPeer>;
const read = (peer: Peer) => peer.access.read(peer.membership()!);

function until(peer: Peer, ready: () => boolean): Promise<void> {
  if (ready()) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => {
      unsubscribe();
      reject(new Error("Timed out waiting for room text"));
    }, 1500);
    const unsubscribe = peer.access.subscribe(() => {
      if (!ready()) return;
      clearTimeout(timeout);
      unsubscribe();
      resolve();
    });
  });
}

test("three ports share host sequence; forged and stale writes fail", async t => {
  const host = openRoomTextHost(true, gates)!;
  t.after(host.close);
  const firstPort = host.attach(1)!;
  const peers = [connectRoomTextPeer(firstPort), connectRoomTextPeer(host.attach(2)!),
    connectRoomTextPeer(host.attach(3)!)];
  t.after(() => peers.forEach(peer => peer.disconnect()));
  await Promise.all(peers.map(peer => until(peer, () => !!read(peer))));
  const [first, second, third] = peers;
  firstPort.postMessage({ type: "write", kind: "chat", text: "forged", viewer: 2, sequence: 99 });
  firstPort.postMessage({ type: "write", kind: "memo", text: "" });
  assert.ok(await first.access.write(first.membership()!, "chat", "synthetic chat"));
  await Promise.all(peers.map(peer => until(peer, () => read(peer)?.chat.length === 1)));
  assert.ok(await second.access.write(second.membership()!, "memo", "synthetic memo"));
  await Promise.all(peers.map(peer => until(peer, () => !!read(peer)?.memo)));
  assert.deepEqual(read(third), read(first));
  assert.deepEqual(host.audit(), [
    { viewer: 1, generation: 1, kind: "chat", sequence: 1 },
    { viewer: 2, generation: 2, kind: "memo", sequence: 2 },
  ]);
  const stale = first.membership()!;
  firstPort.postMessage({ type: "write", kind: "chat", text: "queued before replacement" });
  const replacement = connectRoomTextPeer(host.attach(1)!);
  t.after(replacement.disconnect);
  await until(first, () => !read(first));
  await until(replacement, () => !!read(replacement));
  assert.equal(replacement.membership()?.generation, 4);
  assert.equal(first.access.write(stale, "memo", "late"), false);
  assert.ok(host.revoke(2));
  await until(second, () => !read(second));
  host.close();
  await Promise.all([third, replacement].map(peer => until(peer, () => !read(peer))));
  assert.equal(host.readRetained(), undefined);
  assert.equal(host.audit().length, 2);
});

test("disconnect hides content immediately and drains earlier host commits", async t => {
  const host = openRoomTextHost(true, gates)!;
  t.after(host.close);
  const writer = connectRoomTextPeer(host.attach(1)!);
  const observer = connectRoomTextPeer(host.attach(2)!);
  t.after(observer.disconnect);
  await Promise.all([writer, observer].map(peer => until(peer, () => !!read(peer))));
  const claim = writer.membership()!;
  const first = writer.access.write(claim, "chat", "first");
  const second = writer.access.write(claim, "chat", "next");
  writer.disconnect();
  assert.equal(writer.access.read(claim), undefined);
  assert.equal(writer.access.write(claim, "chat", "late"), false);
  assert.deepEqual(await Promise.all([first, second]), [true, true]);
  await until(observer, () => read(observer)?.chat.length === 2);
  assert.deepEqual(read(observer)?.chat.map(entry => entry.text), ["first", "next"]);
  assert.deepEqual(host.audit().map(entry => entry.sequence), [1, 2]);
});

test("host opt-in and every gate control opening and active ports", async () => {
  assert.equal(openRoomTextHost(false, gates), undefined);
  for (const key of ROOM_GATE_KEYS) {
    const denied = { ...gates, [key]: false };
    assert.equal(openRoomTextHost(true, denied), undefined, key);
    const host = openRoomTextHost(true, gates, approval)!;
    const peer = connectRoomTextPeer(host.attach(1)!);
    try {
      await until(peer, () => !!read(peer));
      host.updateGates(denied);
      await until(peer, () => !read(peer));
      assert.equal(host.attach(2), undefined, key);
      assert.equal(host.readRetained(), undefined, key);
    } finally {
      peer.disconnect();
      host.close();
    }
  }
});

test("explicit retention is host-only and expires or is discarded on gate denial", async () => {
  for (const expire of [true, false]) {
    const host = openRoomTextHost(true, gates, approval)!;
    const peer = connectRoomTextPeer(host.attach(1)!);
    try {
      await until(peer, () => !!read(peer));
      assert.ok(await peer.access.write(peer.membership()!, "memo", "retained synthetic memo"));
      await until(peer, () => !!read(peer)?.memo);
      host.close();
      await until(peer, () => !read(peer));
      assert.equal(host.readRetained()?.value.memo?.text, "retained synthetic memo");
      if (expire) {
        assert.ok(host.advanceRetentionTo(4));
        assert.ok(host.readRetained());
        assert.ok(host.advanceRetentionTo(5));
      } else {
        host.updateGates({ ...gates, entitled: false });
      }
      assert.equal(host.readRetained(), undefined);
    } finally {
      peer.disconnect();
      host.close();
    }
  }
});

test("delayed peers never observe text after revocation or replacement", async t => {
  const host = openRoomTextHost(true, gates)!;
  t.after(host.close);
  const writer = connectRoomTextPeer(host.attach(1)!);
  t.after(writer.disconnect);
  await until(writer, () => !!read(writer));
  assert.ok(await writer.access.write(writer.membership()!, "chat", "before attach"));
  await until(writer, () => read(writer)?.chat.length === 1);
  for (const mode of ["revoked", "replaced", "pending ready", "delayed update"]) {
    const port = host.attach(2)!;
    const messages: string[] = [];
    port.addEventListener("message", event => messages.push(event.data.type));
    if (mode === "delayed update") {
      assert.ok(await writer.access.write(writer.membership()!, "memo", "while waiting"));
      await until(writer, () => !!read(writer)?.memo);
    }
    if (mode === "replaced") {
      const next = connectRoomTextPeer(host.attach(2)!);
      t.after(next.disconnect);
      await until(next, () => !!read(next));
    } else if (mode !== "pending ready") assert.ok(host.revoke(2));
    const peer = connectRoomTextPeer(port);
    t.after(peer.disconnect);
    const snapshots = [read(peer)];
    peer.access.subscribe(() => snapshots.push(read(peer)));
    if (mode === "pending ready") assert.ok(host.revoke(2));
    await until(peer, () => snapshots.length > 1);
    assert.deepEqual(snapshots, [undefined, undefined], mode);
    assert.equal(peer.membership(), undefined);
    assert.ok(!messages.includes("snapshot"), mode);
  }
});
