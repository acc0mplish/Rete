import assert from "node:assert/strict";
import { test } from "node:test";
import { openSyntheticRoomConversation } from "../src/lib/room-conversation.ts";
import { ROOM_GATE_KEYS } from "../src/lib/room-gates.ts";
import { TEXT_SEND_LIMIT } from "../src/lib/text-send.ts";

const gates = {
  includedInBuild: true, enabled: true, organizationAllows: true,
  entitled: true, supportsViewOnly: true,
};

test("subscribers read stable snapshots and lose access synchronously", () => {
  const room = openSyntheticRoomConversation(true, gates)!;
  const first = room.invite(1)!;
  const peer = room.invite(2)!;
  const initial = room.read(first);
  assert.ok(initial === room.read(peer));
  const updates: boolean[] = [];
  const unsubscribe = room.subscribe(() => updates.push(room.read(peer) !== undefined));
  assert.ok(room.write(first, "chat", "sample"));
  assert.ok(initial !== room.read(first));
  assert.ok(room.read(first) === room.read(first));
  assert.ok(room.write(peer, "memo", "sample"));
  assert.ok(room.remove(peer, "revoked"));
  assert.equal(room.write(peer, "chat", "sample"), false);
  unsubscribe();
  room.close();
  assert.deepEqual(updates, [true, true, false]);
});

test("chat and shared memo attribute text to the live registration", () => {
  const room = openSyntheticRoomConversation(true, gates)!;
  const first = room.invite(1)!;
  const second = room.invite(2)!;
  assert.equal(room.write(first, "chat", "테스트 <b>🌿</b>"), true);
  assert.equal(room.write(first, "memo", "first memo"), true);
  assert.equal(room.write(second, "memo", "updated memo"), true);
  assert.deepEqual(room.read(first), room.read(second));
  assert.deepEqual(room.read(second), {
    chat: [{ sequence: 1, kind: "chat", viewer: 1, generation: first.generation, text: "테스트 <b>🌿</b>" }],
    memo: { sequence: 3, kind: "memo", viewer: 2, generation: second.generation, text: "updated memo" },
  });
  assert.deepEqual(room.audit(), [
    { sequence: 1, kind: "chat", viewer: 1, generation: first.generation },
    { sequence: 2, kind: "memo", viewer: 1, generation: first.generation },
    { sequence: 3, kind: "memo", viewer: 2, generation: second.generation },
  ]);
});

test("copied, forged, and foreign claims cannot read or create room records", () => {
  const room = openSyntheticRoomConversation(true, gates)!;
  const otherRoom = openSyntheticRoomConversation(true, gates)!;
  const member = room.invite(1)!;
  const foreign = otherRoom.invite(1)!;
  const wrongViewer = otherRoom.invite(2)!;
  assert.deepEqual(foreign, member);
  assert.equal(otherRoom.write(foreign, "chat", "other room"), true);
  for (const claim of [{ ...member }, { ...member, generation: 999 }, foreign, wrongViewer]) {
    assert.equal(room.read(claim), undefined);
    assert.equal(room.write(claim, "chat", "rejected"), false);
    assert.equal(room.write(claim, "memo", "rejected"), false);
    assert.equal(room.remove(claim, "revoked"), false);
  }
  assert.deepEqual(room.read(member), { chat: [], memo: null });
  assert.deepEqual(room.audit(), []);
});

for (const cause of ["replaced", "revoked", "disconnected"] as const) {
  test(`rejects delayed writes after ${cause}`, () => {
    const room = openSyntheticRoomConversation(true, gates)!;
    const stale = room.invite(1)!;
    const delayed = () => room.write(stale, "memo", "late");
    if (cause !== "replaced") assert.equal(room.remove(stale, cause), true);
    const replacement = room.invite(1)!;
    assert.equal(delayed(), false);
    assert.equal(room.read(stale), undefined);
    assert.equal(room.write(replacement, "memo", "current"), true);
    assert.equal(room.read(replacement)?.memo?.generation, replacement.generation);
    assert.equal(room.audit().length, 1);
  });
}

for (const gate of ROOM_GATE_KEYS) {
  test(`requires ${gate} at entry and closes permanently when denied`, () => {
    const denied = { ...gates, [gate]: false };
    assert.equal(openSyntheticRoomConversation(true, denied), undefined);
    const room = openSyntheticRoomConversation(true, gates)!;
    const member = room.invite(1)!;
    assert.equal(room.write(member, "chat", "discarded"), true);
    room.updateGates(denied);
    room.updateGates(gates);
    room.close();
    assert.equal(room.closeCause(), "gate-denied");
    assert.equal(room.read(member), undefined);
    assert.equal(room.write(member, "chat", "late"), false);
    assert.equal(room.invite(2), undefined);
    assert.equal(room.readRetained(), undefined);
    assert.equal(room.audit().length, 1);
  });
}

test("requires opt-in and only handles valid text", () => {
  assert.equal(openSyntheticRoomConversation(false, gates), undefined);
  const room = openSyntheticRoomConversation(true, gates)!;
  const member = room.invite(1)!;
  for (const text of ["", "\uD800", "a".repeat(TEXT_SEND_LIMIT + 1)]) {
    assert.equal(room.write(member, "chat", text), false);
    assert.equal(room.write(member, "memo", text), false);
  }
  assert.equal(room.write(member, "voice" as "chat", "text"), false);
  assert.equal(room.write(member, "chat", new Uint8Array() as unknown as string), false);
  assert.deepEqual(room.audit(), []);
  assert.equal(room.write(member, "chat", "a".repeat(TEXT_SEND_LIMIT)), true);
});
