import assert from "node:assert/strict";
import { test } from "node:test";
import { ROOM_GATE_KEYS } from "../src/lib/room-gates.ts";
import { openLocalGuestRoom, ROOM_GUEST_SOURCE, ROOM_GUEST_TTL_MS } from "../src/lib/room-guest.ts";

const gates = {
  includedInBuild: true, enabled: true, organizationAllows: true, entitled: true, supportsViewOnly: true,
};
const fixture = (now = () => 100) => openLocalGuestRoom(ROOM_GUEST_SOURCE, true, gates, now)!;
type Fixture = ReturnType<typeof fixture>;
const issue = (room: Fixture) => room.issue(room.operator, room.guest, room.room)!;
const join = (room: Fixture, invite: ReturnType<typeof issue>) =>
  room.join(room.guest, invite.claim, invite.credential);

test("web guest joins once and only a current reader can view generated frames", async () => {
  const room = fixture();
  const other = fixture();
  assert.equal(room.issue({ ...room.operator }, room.guest, room.room), undefined);
  assert.equal(room.issue(room.operator, other.guest, room.room), undefined);
  assert.equal(room.issue(room.operator, room.guest, other.room), undefined);
  const stale = issue(room);
  const invite = issue(room);
  assert.equal(join(room, stale), undefined);
  assert.equal(room.join(other.guest, invite.claim, invite.credential), undefined);
  assert.equal(room.join(room.guest, { ...invite.claim }, invite.credential), undefined);
  assert.equal(room.join(room.guest, invite.claim, Symbol()), undefined);
  assert.equal(room.publish(), false);
  const consume = () => Promise.resolve().then(() => join(room, invite));
  const [reader, replay] = await Promise.all([consume(), consume()]);
  assert.ok(reader);
  assert.equal(replay, undefined);
  assert.equal(room.allows(reader, "webView"), true);
  for (const surface of ["input", "terminal", "device"]) assert.equal(room.allows(reader, surface), false);
  assert.equal(room.publish(), true);
  assert.equal(reader.read({ ...reader.membership }), undefined);
  const delivery = reader.read(reader.membership);
  assert.ok(delivery);
  assert.equal(reader.isCurrent(delivery), true);
  assert.equal(room.leave(other.guest, reader), false);
  assert.equal(room.leave(room.guest, reader), true);
  assert.equal(reader.isCurrent(delivery), false);
  assert.equal(join(room, invite), undefined);
  const replacement = issue(room);
  assert.ok(replacement.claim.generation > invite.claim.generation);
  assert.equal(room.revoke(room.operator, invite.claim), false);
  assert.equal(room.revoke(room.operator, replacement.claim), true);
  assert.equal(join(room, replacement), undefined);
});

test("expiry, explicit close and each denied gate fail closed", () => {
  let time = 100;
  const timed = fixture(() => time);
  const expired = issue(timed);
  time += ROOM_GUEST_TTL_MS;
  assert.equal(join(timed, expired), undefined);
  time--;
  assert.equal(join(timed, expired), undefined);
  const next = issue(timed);
  timed.close();
  assert.equal(join(timed, next), undefined);
  assert.equal(openLocalGuestRoom("https://external.invalid", true, gates), undefined);
  assert.equal(openLocalGuestRoom(ROOM_GUEST_SOURCE, false, gates), undefined);

  for (const key of ROOM_GATE_KEYS) {
    const denied = { ...gates, [key]: false };
    assert.equal(openLocalGuestRoom(ROOM_GUEST_SOURCE, true, denied), undefined);
    const room = fixture();
    const pending = fixture();
    const invite = issue(pending);
    const reader = join(room, issue(room))!;
    assert.equal(room.publish(), true);
    const delivery = reader.read(reader.membership);
    assert.ok(delivery);
    assert.equal(room.publish(), true);
    room.updateGates(denied);
    pending.updateGates(denied);
    room.updateGates(gates);
    assert.equal(reader.snapshot().cause, "gate-denied");
    assert.equal(reader.isCurrent(delivery), false);
    assert.equal(reader.read(reader.membership), undefined);
    assert.equal(room.allows(reader, "webView"), false);
    assert.equal(room.issue(room.operator, room.guest, room.room), undefined);
    assert.equal(join(pending, invite), undefined);
  }
});
