import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import test from "node:test";
import { openLocalRoom } from "../../client/src/lib/room.ts";
import { signRoomApproval } from "./registry/room-approval.mjs";
import * as roomInput from "./registry/room-local-input.mjs";

const { openSyntheticRoomInput, ROOM_LOCAL_CANVAS } = roomInput;
const host = generateKeyPairSync("ed25519");
const gates = {
  includedInBuild: true,
  enabled: true,
  organizationAllows: true,
  entitled: true,
  supportsViewOnly: true,
};

function fixture() {
  let now = 10;
  const local = openLocalRoom(true, gates);
  const readers = new Map();
  const input = openSyntheticRoomInput({
    hostOptIn: true, gates, hostApprovalKey: host.publicKey, clock: () => now,
    trustedReader: viewer => readers.get(viewer),
  });
  function join(viewer) {
    const reader = local.invite(viewer, "view-only");
    readers.set(viewer, reader);
    return input.join(reader);
  }
  const token = member =>
    signRoomApproval(host.privateKey, { ...input.propose(member), expiresAt: 20 });
  const point = (x, y) => Object.freeze({ x, y });
  return { input, join, token, point };
}

test("approved owner moves the bounded pointer and audit omits the payload", () => {
  const { input, join, token, point } = fixture();
  const first = join(1);
  const second = join(2);
  const start = point(173, 117);
  assert.deepEqual(Object.keys(roomInput), ["ROOM_LOCAL_CANVAS", "openSyntheticRoomInput"]);
  for (const method of ["admitTestAction", "demote", "movePointer"]) {
    assert.equal(Object.hasOwn(input, method), false);
  }
  assert.deepEqual(ROOM_LOCAL_CANVAS, { width: 192, height: 128 });
  assert.equal(input.move(first, 1, start), false);
  assert.equal(input.canvas().deliveries, 0);
  assert.equal(input.canvas().pointer, null);
  const otherKey = generateKeyPairSync("ed25519").privateKey;
  const wrongSigner = signRoomApproval(otherKey, { ...input.propose(first), expiresAt: 20 });
  assert.equal(input.approve(first, wrongSigner), false);
  assert.equal(input.approve(first, token(first)), true);
  assert.equal(input.move(first, 2, start), true);
  const snapshot = input.canvas();
  assert.deepEqual(snapshot, { width: 192, height: 128, pointer: { x: 173, y: 117 }, deliveries: 1 });
  assert.ok(Object.isFrozen(snapshot) && Object.isFrozen(snapshot.pointer));
  assert.equal(input.move(second, 1, point(1, 1)), false);
  assert.equal(input.canvas().deliveries, 1);
  const admissions = input.timeline(first).filter(event => event.kind === "admission");
  assert.deepEqual(admissions.map(event => event.result), ["denied", "authorized"]);
  assert.equal(admissions.filter(event => event.result === "authorized").length, snapshot.deliveries);
  const audit = JSON.stringify(input.timeline(first));
  assert.ok(!audit.includes('"x"') && !audit.includes('"y"'));
  assert.ok(!audit.includes("173") && !audit.includes("117"));
});

test("pointer data must be exact frozen safe integer fields without accessors", () => {
  const { input, join, token, point } = fixture();
  const member = join(1);
  assert.equal(input.approve(member, token(member)), true);
  assert.equal(input.move(member, 1, point(0, 0)), true);
  assert.equal(input.move(member, 2, point(191, 127)), true);
  const nullPrototype = Object.freeze(Object.assign(Object.create(null), { x: 5, y: 6 }));
  assert.equal(input.move(member, 3, nullPrototype), true);
  let reads = 0;
  const accessor = Object.freeze(Object.defineProperties({}, {
    x: { enumerable: true, get() { reads++; return 4; } },
    y: { enumerable: true, value: 5 },
  }));
  const nonEnumerable = Object.freeze(Object.defineProperties({}, {
    x: { value: 1 }, y: { value: 2, enumerable: true },
  }));
  const invalid = [
    { x: 1, y: 1 },
    Object.freeze({ x: 1 }),
    Object.freeze({ x: 1, y: 1, z: 2 }),
    Object.freeze({ x: 1, y: 1, [Symbol("extra")]: 2 }),
    Object.freeze([1, 2]),
    Object.freeze(Object.assign(Object.create({}), { x: 1, y: 1 })),
    Object.freeze(Object.assign(Object.create({ x: 1 }), { y: 1 })),
    accessor,
    nonEnumerable,
    point(-1, 0), point(0, -1), point(192, 0), point(0, 128),
    point(1.5, 0), point(0, NaN), point(Infinity, 0),
    point(Number.MAX_SAFE_INTEGER + 1, 0), point("1", 0), point(null, 0),
  ];
  for (const value of invalid) assert.equal(input.move(member, 4, value), false);
  assert.equal(reads, 0);
  assert.equal(input.canvas().deliveries, 3);
  assert.deepEqual(input.canvas().pointer, { x: 5, y: 6 });
  assert.equal(input.move(member, 4, point(7, 8)), true);
  assert.deepEqual(input.canvas().pointer, { x: 7, y: 8 });
});

test("replay, stale sequences and foreign memberships never deliver", () => {
  const firstRoom = fixture();
  const otherRoom = fixture();
  const member = firstRoom.join(1);
  const second = firstRoom.join(2);
  const foreign = otherRoom.join(1);
  assert.equal(firstRoom.input.approve(member, firstRoom.token(member)), true);
  assert.equal(firstRoom.input.move(member, 1, firstRoom.point(2, 3)), true);
  const rows = firstRoom.input.timeline(member).length;
  assert.equal(firstRoom.input.move(member, 1, firstRoom.point(9, 9)), false);
  assert.equal(firstRoom.input.timeline(member).length, rows);
  for (const sequence of [0, -1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
    assert.equal(firstRoom.input.move(member, sequence, firstRoom.point(9, 9)), false);
  }
  assert.equal(firstRoom.input.move(member, 2, firstRoom.point(4, 5)), true);
  assert.equal(firstRoom.input.move(member, 1, firstRoom.point(9, 9)), false);
  assert.equal(firstRoom.input.move({ ...member }, 3, firstRoom.point(9, 9)), false);
  assert.equal(firstRoom.input.move(foreign, 1, firstRoom.point(9, 9)), false);
  assert.equal(firstRoom.input.move(second, 1, firstRoom.point(6, 7)), false);
  assert.deepEqual(firstRoom.input.timeline(foreign), []);
  assert.equal(firstRoom.input.canvas().deliveries, 2);
  assert.deepEqual(firstRoom.input.canvas().pointer, { x: 4, y: 5 });
  assert.deepEqual(firstRoom.input.timeline(second).map(event => event.result), ["denied"]);
  const authorized = firstRoom.input.timeline(member)
    .filter(event => event.kind === "admission" && event.result === "authorized");
  assert.equal(authorized.length, firstRoom.input.canvas().deliveries);
});
