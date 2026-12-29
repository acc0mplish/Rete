import assert from "node:assert/strict";
import { test } from "node:test";
import { openSyntheticRoomConversation } from "../src/lib/room-conversation.ts";
import { MAX_ROOM_RETENTION_MS } from "../src/lib/room-retention.ts";
import type { SyntheticRetentionApproval } from "../src/lib/room-retention.ts";

const gates = {
  includedInBuild: true, enabled: true, organizationAllows: true,
  entitled: true, supportsViewOnly: true,
};
const approved = { syntheticOnly: true, separatelyApproved: true, ttlMs: 25 } as const;

function populate(approval?: SyntheticRetentionApproval) {
  const room = openSyntheticRoomConversation(true, gates, approval)!;
  const member = room.invite(1)!;
  assert.equal(room.write(member, "chat", "synthetic chat"), true);
  assert.equal(room.write(member, "memo", "synthetic memo"), true);
  return { room, member };
}

test("host close discards both texts by default and rejects late work", () => {
  const { room, member } = populate();
  room.close();
  assert.equal(room.closeCause(), "host-closed");
  assert.equal(room.read(member), undefined);
  assert.equal(room.write(member, "chat", "late"), false);
  assert.equal(room.write(member, "memo", "late"), false);
  assert.equal(room.invite(2), undefined);
  assert.equal(room.readRetained(), undefined);
  assert.deepEqual(room.audit().map(({ kind }) => kind), ["chat", "memo"]);
  assert.equal(JSON.stringify(room.audit()).includes("synthetic"), false);
});

test("approved local retention starts at close, expires exactly, and cannot be revived", () => {
  const { room, member } = populate(approved);
  const texts = room.read(member);
  assert.equal(room.advanceRetentionTo(100), true);
  assert.equal(room.readRetained(), undefined);
  room.close();
  assert.equal(room.read(member), undefined);
  assert.deepEqual(room.readRetained(), { expiresAt: 125, value: texts });
  assert.equal(openSyntheticRoomConversation(true, gates, approved)!.readRetained(), undefined);
  assert.equal(room.advanceRetentionTo(124), true);
  room.close();
  assert.equal(room.readRetained()?.expiresAt, 125);
  assert.equal(room.advanceRetentionTo(125), true);
  assert.equal(room.readRetained(), undefined);
  assert.equal(room.advanceRetentionTo(124), false);
  assert.equal(room.advanceRetentionTo(Infinity), false);
  room.close();
  assert.equal(room.readRetained(), undefined);
});

test("invalid approval or deadline cannot retain text", () => {
  const invalid = [
    { ...approved, separatelyApproved: false },
    { ...approved, syntheticOnly: false },
    ...[0, -1, 1.5, Infinity, MAX_ROOM_RETENTION_MS + 1].map(ttlMs => ({ ...approved, ttlMs })),
  ];
  for (const policy of invalid) {
    const { room } = populate(policy as SyntheticRetentionApproval);
    room.close();
    assert.equal(room.readRetained(), undefined);
  }
  const { room } = populate(approved);
  assert.equal(room.advanceRetentionTo(Number.MAX_SAFE_INTEGER), true);
  room.close();
  assert.equal(room.readRetained(), undefined);
});

test("gate denial discards text even with retention approval", () => {
  const { room, member } = populate(approved);
  room.updateGates({ ...gates, organizationAllows: false });
  room.close();
  assert.equal(room.closeCause(), "gate-denied");
  assert.equal(room.read(member), undefined);
  assert.equal(room.readRetained(), undefined);
});

test("a first-read denial closes the room permanently even if the getter changes", () => {
  const { room, member } = populate(approved);
  let reads = 0;
  let lastReads = 0;
  room.updateGates({
    ...gates,
    get enabled() { return ++reads > 1; },
    get supportsViewOnly() { lastReads++; return true; },
  });
  assert.equal(reads, 1);
  assert.equal(lastReads, 1);
  room.updateGates(gates);
  assert.equal(room.closeCause(), "gate-denied");
  assert.equal(room.invite(2), undefined);
  assert.equal(room.write(member, "chat", "late"), false);
  room.close();
  assert.equal(room.closeCause(), "gate-denied");
  assert.equal(room.readRetained(), undefined);
});

test("a failing subscriber cannot hide disposal from the next subscriber", () => {
  for (const deny of [true, false]) {
    const { room, member } = populate();
    let display = room.read(member);
    assert.ok(display);
    room.subscribe(() => { throw new Error("subscriber failed"); });
    room.subscribe(() => { display = room.read(member); });
    if (deny) room.updateGates({ ...gates, enabled: false });
    else room.close();
    assert.equal(display, undefined);
  }
});

test("later gate denial also purges an approved archive", () => {
  const { room } = populate(approved);
  room.close();
  assert.ok(room.readRetained());
  room.updateGates({ ...gates, entitled: false });
  room.updateGates(gates);
  room.close();
  assert.equal(room.readRetained(), undefined);
});

test("approval requires own data properties and never evaluates accessors", () => {
  let reads = 0;
  for (const input of [
    { ...approved, get ttlMs() { return ++reads <= 3 ? 25 : 60_001; } },
    { ...approved, get separatelyApproved() { throw new Error("unexpected read"); } },
    Object.create(approved), null, {}, ...[NaN, "25", 25n, true, null, Number.MAX_VALUE]
      .map(ttlMs => ({ ...approved, ttlMs })),
    new Proxy(approved, { getOwnPropertyDescriptor() { throw new Error("unavailable"); } }),
  ]) {
    const { room } = populate(input as SyntheticRetentionApproval);
    room.close();
    assert.equal(room.readRetained(), undefined);
  }
  assert.equal(reads, 0);
});

test("the maximum TTL is pinned at opening", () => {
  const policy = { ...approved, ttlMs: MAX_ROOM_RETENTION_MS };
  const { room } = populate(policy);
  policy.ttlMs++;
  room.close();
  assert.equal(room.readRetained()?.expiresAt, 60_000);
  room.advanceRetentionTo(60_000);
  assert.equal(room.readRetained(), undefined);
});
