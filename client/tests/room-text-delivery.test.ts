import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";
import { takePresentation } from "../src/lib/room-text-approval.ts";
import { openRoomTextHost } from "../src/lib/room-text-channel.ts";
import { connectRoomTextPeer } from "../src/lib/room-text-peer.ts";

const gates = {
  includedInBuild: true, enabled: true, organizationAllows: true, entitled: true, supportsViewOnly: true,
};

test("already queued delivery cannot present revoked text", { timeout: 3000 }, async t => {
  const host = openRoomTextHost(true, gates)!;
  t.after(host.close);
  const writer = connectRoomTextPeer(host.attach(1)!);
  t.after(writer.disconnect);
  await new Promise<void>(resolve => writer.access.subscribe(() => resolve()));
  assert.equal(await writer.access.write(writer.membership()!, "chat", "private draft"), true);
  const port = host.attach(2)!;
  const present = takePresentation(port)!;
  const wire: unknown[] = [];
  port.addEventListener("message", event => wire.push(event.data));
  port.postMessage({ type: "ready" });
  for (let n = 0; n < 100 && !present(); n++) await setImmediate();
  assert.equal(present()?.snapshot.chat[0].text, "private draft");
  assert.ok(host.revoke(2));
  assert.equal(present(), undefined);
  const late = connectRoomTextPeer(port, present);
  t.after(late.disconnect);
  const seen: unknown[] = [];
  await new Promise<void>(resolve => late.access.subscribe(() => {
    seen.push(late.access.read(late.membership()!));
    resolve();
  }));
  assert.deepEqual(seen, [undefined]);
  assert.ok(!JSON.stringify(wire).includes("private draft"));
});

test("leaving cannot confirm a revoked queued write", { timeout: 3000 }, async t => {
  const host = openRoomTextHost(true, gates)!;
  t.after(host.close);
  const peer = connectRoomTextPeer(host.attach(1)!);
  await new Promise<void>(resolve => peer.access.subscribe(() => resolve()));
  const result = peer.access.write(peer.membership()!, "chat", "not committed");
  assert.ok(result instanceof Promise);
  peer.disconnect();
  assert.ok(host.revoke(1));
  assert.equal(await result, false);
  assert.deepEqual(host.audit(), []);
});

test("a write awaiting host acceptance fails on replacement before stop delivery", async t => {
  const host = openRoomTextHost(true, gates)!;
  t.after(host.close);
  const peer = connectRoomTextPeer(host.attach(1)!);
  t.after(peer.disconnect);
  await new Promise<void>(resolve => peer.access.subscribe(() => resolve()));
  const old = peer.membership()!;
  const result = peer.access.write(old, "memo", "in flight");
  assert.ok(result instanceof Promise);
  const next = connectRoomTextPeer(host.attach(1)!);
  t.after(next.disconnect);
  assert.equal(peer.access.write(old, "chat", "late"), false);
  assert.equal(peer.access.read(old), undefined);
  assert.equal(await result, false);
  assert.deepEqual(host.audit(), []);
});
