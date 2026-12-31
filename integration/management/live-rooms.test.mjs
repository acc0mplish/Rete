import test from 'node:test';
import assert from 'node:assert/strict';

import { createLiveRooms } from './registry/live-rooms.mjs';

const SITE = 'site-a';
const OTHER_SITE = 'site-b';
const BASE_TIME = 1_800_000_000_000;
const ROOM_TTL_MS = 60 * 60 * 1000;
const INVITE_TTL_MS = 5 * 60 * 1000;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function createHarness({ site = SITE, clockStart = BASE_TIME } = {}) {
  let clock = clockStart;
  const accounts = new Map([
    ['alice', { id: 'user-alice', label: 'Alice', admin: true, allowed: new Set([SITE]) }],
    ['bob', { id: 'user-bob', label: 'Bob', admin: false, allowed: new Set([SITE]) }],
    ['carol', { id: 'user-carol', label: 'Carol', admin: false, allowed: new Set([SITE]) }],
    ['dave', { id: 'user-dave', label: 'Dave', admin: false, allowed: new Set([SITE]) }],
    ['mallory', { id: 'user-mallory', label: 'Mallory', admin: false, allowed: new Set([OTHER_SITE]) }],
    ['nobody', null],
  ]);
  for (let i = 1; i <= 20; i += 1) {
    accounts.set(`guest${i}`, {
      id: `user-guest${i}`,
      label: `Guest ${i}`,
      admin: false,
      allowed: new Set([SITE]),
    });
  }

  const scopeCalls = [];
  const scope = (member) => {
    scopeCalls.push(member);
    const key = member && member.key;
    if (!accounts.has(key)) return null;
    const account = accounts.get(key);
    if (account === null) {
      return { configured: null, admin: false, allowed: new Set(), revision: 1 };
    }
    return {
      configured: { id: account.id, label: account.label },
      admin: account.admin,
      allowed: account.allowed,
      revision: 1,
    };
  };

  const rooms = createLiveRooms({ scope, site, now: () => clock });

  return {
    rooms,
    scope,
    scopeCalls,
    as(key) {
      return { key };
    },
    set(key, patch) {
      const account = accounts.get(key);
      if (!account) throw new Error(`unknown account ${key}`);
      if (Object.prototype.hasOwnProperty.call(patch, 'allowed')) account.allowed = patch.allowed;
      if (Object.prototype.hasOwnProperty.call(patch, 'admin')) account.admin = patch.admin;
      if (Object.prototype.hasOwnProperty.call(patch, 'label')) account.label = patch.label;
    },
    advance(ms) {
      clock += ms;
    },
    now() {
      return clock;
    },
  };
}

function expectStatus(fn, status, code) {
  let thrown;
  try {
    fn();
  } catch (error) {
    thrown = error;
  }
  assert.ok(thrown, `expected an error with status ${status}`);
  assert.equal(thrown.status, status);
  if (code !== undefined) assert.equal(thrown.code, code);
  return thrown;
}

test('list requires a configured identity on the enabled site and reports canHost', () => {
  const h = createHarness();
  const alice = h.as('alice');
  const bob = h.as('bob');

  assert.deepEqual(h.rooms(alice, { action: 'list' }), { rooms: [], canHost: true });
  assert.deepEqual(h.rooms(bob, { action: 'list' }), { rooms: [], canHost: false });
  assert.equal(h.scopeCalls.length, 2);

  // Not allowed on this site, missing identity, or missing scope.
  expectStatus(() => h.rooms(h.as('mallory'), { action: 'list' }), 403, 'forbidden');
  expectStatus(() => h.rooms(h.as('nobody'), { action: 'list' }), 403, 'forbidden');
  expectStatus(() => h.rooms({ key: 'unknown' }, { action: 'list' }), 403, 'forbidden');
  expectStatus(() => h.rooms(null, { action: 'list' }), 403, 'forbidden');
  expectStatus(() => h.rooms(h.as('mallory'), { action: 'join', invite: 'x' }), 403, 'forbidden');

  // Admin-only create.
  expectStatus(() => h.rooms(bob, { action: 'create', title: 'Nope' }), 403, 'forbidden');

  // Without RETE_ROOM_SITE / an enabled site every operation is refused.
  const disabled = createHarness({ site: '' });
  expectStatus(() => disabled.rooms(disabled.as('alice'), { action: 'list' }), 403, 'forbidden');
  expectStatus(
    () => disabled.rooms(disabled.as('alice'), { action: 'create', title: 'Disabled' }),
    403,
    'forbidden',
  );

  // The scope function is consulted on every single operation.
  const before = h.scopeCalls.length;
  h.rooms(alice, { action: 'list' });
  h.rooms(alice, { action: 'create', title: 'Tracked' });
  h.rooms(alice, { action: 'list' });
  assert.equal(h.scopeCalls.length, before + 3);
});

test('authenticated users create, invite, join, chat, leave, and end rooms', () => {
  const h = createHarness();
  const alice = h.as('alice');
  const bob = h.as('bob');
  const carol = h.as('carol');
  const dave = h.as('dave');

  const created = h.rooms(alice, { action: 'create', title: '  Launch Review  ' });
  assert.deepEqual(Object.keys(created), ['room']);
  const room = created.room;
  assert.match(room.id, UUID_RE);
  assert.equal(room.title, 'Launch Review');
  assert.equal(room.hostId, 'user-alice');
  assert.equal(room.selfId, 'user-alice');
  assert.equal(room.expiresAt, h.now() + ROOM_TTL_MS);
  assert.deepEqual(room.members, [{ id: 'user-alice', label: 'Alice', canChat: true }]);
  assert.deepEqual(room.messages, []);
  assert.deepEqual(Object.keys(room).sort(), [
    'expiresAt',
    'hostId',
    'id',
    'members',
    'messages',
    'selfId',
    'title',
  ]);

  // Only the host sees the room before anyone joins; list never leaks others' rooms.
  assert.equal(h.rooms(alice, { action: 'list' }).rooms.length, 1);
  assert.deepEqual(h.rooms(bob, { action: 'list' }).rooms, []);
  assert.deepEqual(h.rooms(dave, { action: 'list' }).rooms, []);

  // Invite is a random single-use UUID valid for five minutes and never in the room.
  const invitation = h.rooms(alice, { action: 'invite', id: room.id });
  assert.deepEqual(Object.keys(invitation).sort(), ['expiresAt', 'invite', 'room']);
  assert.match(invitation.invite, UUID_RE);
  assert.equal(invitation.expiresAt, h.now() + INVITE_TTL_MS);
  assert.equal(invitation.room.selfId, 'user-alice');
  assert.ok(!JSON.stringify(invitation.room).includes(invitation.invite));
  assert.ok(!('invite' in invitation.room));

  const bobJoined = h.rooms(bob, { action: 'join', invite: invitation.invite });
  assert.equal(bobJoined.room.selfId, 'user-bob');
  assert.equal(bobJoined.room.hostId, 'user-alice');
  assert.deepEqual(bobJoined.room.members, [
    { id: 'user-alice', label: 'Alice', canChat: true },
    { id: 'user-bob', label: 'Bob', canChat: false },
  ]);

  // Single use: a second user cannot reuse the same invite.
  expectStatus(() => h.rooms(carol, { action: 'join', invite: invitation.invite }), 404, 'not_found');

  // A guest is read-only until the host grants chat permission.
  expectStatus(() => h.rooms(bob, { action: 'chat', id: room.id, text: 'hello?' }), 403, 'forbidden');
  expectStatus(() => h.rooms(bob, { action: 'invite', id: room.id }), 403, 'forbidden');
  expectStatus(() => h.rooms(bob, { action: 'end', id: room.id }), 403, 'forbidden');
  expectStatus(
    () => h.rooms(bob, { action: 'permission', id: room.id, memberId: 'user-bob', canChat: true }),
    403,
    'forbidden',
  );
  expectStatus(
    () => h.rooms(bob, { action: 'remove', id: room.id, memberId: 'user-alice' }),
    403,
    'forbidden',
  );

  // Guests still read the room and its history.
  const bobList = h.rooms(bob, { action: 'list' });
  assert.deepEqual(bobList, { rooms: [bobJoined.room], canHost: false });

  const permitted = h.rooms(alice, {
    action: 'permission',
    id: room.id,
    memberId: 'user-bob',
    canChat: true,
  });
  assert.equal(permitted.room.selfId, 'user-alice');
  assert.equal(permitted.room.members.find((m) => m.id === 'user-bob').canChat, true);

  const chatTime = h.now();
  const chatted = h.rooms(bob, { action: 'chat', id: room.id, text: '  hello team  ' });
  assert.equal(chatted.room.messages.length, 1);
  const message = chatted.room.messages[0];
  assert.match(message.id, UUID_RE);
  assert.equal(message.memberId, 'user-bob');
  assert.equal(message.text, 'hello team');
  assert.equal(message.at, chatTime);

  const invitation2 = h.rooms(alice, { action: 'invite', id: room.id });
  const carolJoined = h.rooms(carol, { action: 'join', invite: invitation2.invite });
  assert.equal(carolJoined.room.selfId, 'user-carol');
  assert.equal(carolJoined.room.members.length, 3);
  assert.equal(carolJoined.room.members[2].canChat, false);
  assert.equal(carolJoined.room.messages.length, 1);
  expectStatus(() => h.rooms(carol, { action: 'chat', id: room.id, text: 'hi' }), 403, 'forbidden');

  // Non-members cannot read, chat, leave, invite, or end someone else's room.
  expectStatus(() => h.rooms(dave, { action: 'chat', id: room.id, text: 'peek' }), 404, 'not_found');
  expectStatus(() => h.rooms(dave, { action: 'leave', id: room.id }), 404, 'not_found');
  expectStatus(() => h.rooms(dave, { action: 'end', id: room.id }), 404, 'not_found');
  expectStatus(() => h.rooms(dave, { action: 'invite', id: room.id }), 404, 'not_found');
  expectStatus(
    () => h.rooms(dave, { action: 'permission', id: room.id, memberId: 'user-carol', canChat: true }),
    404,
    'not_found',
  );
  expectStatus(
    () => h.rooms(dave, { action: 'remove', id: room.id, memberId: 'user-carol' }),
    404,
    'not_found',
  );
  assert.deepEqual(h.rooms(dave, { action: 'list' }).rooms, []);
  expectStatus(() => h.rooms(dave, { action: 'join', invite: 'not-a-real-invite' }), 404, 'not_found');

  // Remove a guest and revoke all outstanding invites for that room.
  const outstanding = h.rooms(alice, { action: 'invite', id: room.id });
  const removed = h.rooms(alice, { action: 'remove', id: room.id, memberId: 'user-bob' });
  assert.equal(removed.room.selfId, 'user-alice');
  assert.deepEqual(removed.room.members.map((m) => m.id), ['user-alice', 'user-carol']);
  assert.equal(removed.room.messages.length, 1);

  // The removed member can no longer see or use the room, and old invites fail.
  assert.deepEqual(h.rooms(bob, { action: 'list' }).rooms, []);
  expectStatus(() => h.rooms(bob, { action: 'chat', id: room.id, text: 'still here' }), 404, 'not_found');
  expectStatus(() => h.rooms(bob, { action: 'join', invite: outstanding.invite }), 404, 'not_found');
  expectStatus(() => h.rooms(dave, { action: 'join', invite: outstanding.invite }), 404, 'not_found');

  // A fresh invite lets the removed member return, again read-only by default.
  const fresh = h.rooms(alice, { action: 'invite', id: room.id });
  assert.notEqual(fresh.invite, outstanding.invite);
  const bobBack = h.rooms(bob, { action: 'join', invite: fresh.invite });
  assert.equal(bobBack.room.members.length, 3);
  assert.equal(bobBack.room.members.find((m) => m.id === 'user-bob').canChat, false);

  // Guests may leave; only their own membership ends. Outstanding invites are revoked.
  const beforeBobLeaves = h.rooms(alice, { action: 'invite', id: room.id });
  assert.deepEqual(h.rooms(bob, { action: 'leave', id: room.id }), { room: null });
  assert.deepEqual(h.rooms(bob, { action: 'list' }).rooms, []);
  expectStatus(() => h.rooms(dave, { action: 'join', invite: beforeBobLeaves.invite }), 404, 'not_found');
  assert.equal(h.rooms(alice, { action: 'list' }).rooms.length, 1);

  const beforeCarolLeaves = h.rooms(alice, { action: 'invite', id: room.id });
  assert.deepEqual(h.rooms(carol, { action: 'leave', id: room.id }), { room: null });
  expectStatus(() => h.rooms(dave, { action: 'join', invite: beforeCarolLeaves.invite }), 404, 'not_found');
  const remaining = h.rooms(alice, { action: 'list' }).rooms;
  assert.equal(remaining.length, 1);
  assert.deepEqual(remaining[0].members.map((m) => m.id), ['user-alice']);

  // Host ends the room: it disappears for everyone and all invites die.
  const beforeEnd = h.rooms(alice, { action: 'invite', id: room.id });
  assert.deepEqual(h.rooms(alice, { action: 'end', id: room.id }), { room: null });
  assert.deepEqual(h.rooms(alice, { action: 'list' }).rooms, []);
  assert.deepEqual(h.rooms(carol, { action: 'list' }).rooms, []);
  expectStatus(() => h.rooms(alice, { action: 'end', id: room.id }), 404, 'not_found');
  expectStatus(() => h.rooms(carol, { action: 'join', invite: beforeEnd.invite }), 404, 'not_found');
});

test('host leaving ends the room for every guest and revokes invites', () => {
  const h = createHarness();
  const alice = h.as('alice');
  const bob = h.as('bob');
  const carol = h.as('carol');

  const room = h.rooms(alice, { action: 'create', title: 'Host exit' }).room;
  const inviteBob = h.rooms(alice, { action: 'invite', id: room.id });
  h.rooms(bob, { action: 'join', invite: inviteBob.invite });
  const outstanding = h.rooms(alice, { action: 'invite', id: room.id });

  assert.equal(h.rooms(alice, { action: 'list' }).rooms.length, 1);
  assert.deepEqual(h.rooms(alice, { action: 'leave', id: room.id }), { room: null });
  assert.deepEqual(h.rooms(alice, { action: 'list' }).rooms, []);
  assert.deepEqual(h.rooms(bob, { action: 'list' }).rooms, []);
  expectStatus(() => h.rooms(bob, { action: 'chat', id: room.id, text: 'anyone?' }), 404, 'not_found');
  expectStatus(() => h.rooms(carol, { action: 'join', invite: outstanding.invite }), 404, 'not_found');
});

test('guests join read-only and the host controls guest chat permission', () => {
  const h = createHarness();
  const alice = h.as('alice');
  const bob = h.as('bob');
  const carol = h.as('carol');

  const room = h.rooms(alice, { action: 'create', title: 'Permissions' }).room;
  const inviteBob = h.rooms(alice, { action: 'invite', id: room.id });
  const inviteCarol = h.rooms(alice, { action: 'invite', id: room.id });
  h.rooms(bob, { action: 'join', invite: inviteBob.invite });
  const joined = h.rooms(carol, { action: 'join', invite: inviteCarol.invite });
  assert.deepEqual(joined.room.members.map((m) => m.canChat), [true, false, false]);

  expectStatus(() => h.rooms(bob, { action: 'chat', id: room.id, text: 'nope' }), 403, 'forbidden');
  expectStatus(() => h.rooms(carol, { action: 'chat', id: room.id, text: 'nope' }), 403, 'forbidden');
  expectStatus(
    () => h.rooms(bob, { action: 'permission', id: room.id, memberId: 'user-carol', canChat: true }),
    403,
    'forbidden',
  );
  expectStatus(
    () => h.rooms(bob, { action: 'remove', id: room.id, memberId: 'user-carol' }),
    403,
    'forbidden',
  );

  const granted = h.rooms(alice, {
    action: 'permission',
    id: room.id,
    memberId: 'user-bob',
    canChat: true,
  });
  assert.deepEqual(granted.room.members.map((m) => m.canChat), [true, true, false]);

  const bobChat = h.rooms(bob, { action: 'chat', id: room.id, text: 'allowed now' });
  assert.equal(bobChat.room.messages.length, 1);
  assert.equal(bobChat.room.messages[0].memberId, 'user-bob');
  expectStatus(() => h.rooms(carol, { action: 'chat', id: room.id, text: 'still muted' }), 403, 'forbidden');

  // Carol can still read the history while muted.
  const carolView = h.rooms(carol, { action: 'list' }).rooms[0];
  assert.equal(carolView.messages.length, 1);
  assert.equal(carolView.messages[0].text, 'allowed now');

  const revoked = h.rooms(alice, {
    action: 'permission',
    id: room.id,
    memberId: 'user-bob',
    canChat: false,
  });
  assert.deepEqual(revoked.room.members.map((m) => m.canChat), [true, false, false]);
  expectStatus(() => h.rooms(bob, { action: 'chat', id: room.id, text: 'revoked' }), 403, 'forbidden');

  // The host always keeps chat permission.
  const hostChat = h.rooms(alice, { action: 'chat', id: room.id, text: 'host here' });
  assert.equal(hostChat.room.messages.length, 2);
  assert.equal(hostChat.room.messages[1].memberId, 'user-alice');

  expectStatus(() => h.rooms(carol, { action: 'end', id: room.id }), 403, 'forbidden');
  assert.deepEqual(h.rooms(bob, { action: 'leave', id: room.id }), { room: null });
  assert.deepEqual(h.rooms(carol, { action: 'list' }).rooms[0].members.map((m) => m.id), [
    'user-alice',
    'user-carol',
  ]);
});

test('invites expire after five minutes and rooms expire after one hour', () => {
  const h = createHarness();
  const alice = h.as('alice');
  const bob = h.as('bob');
  const carol = h.as('carol');
  const dave = h.as('dave');

  const room = h.rooms(alice, { action: 'create', title: 'Timed' }).room;
  const createdAt = h.now();

  const inviteA = h.rooms(alice, { action: 'invite', id: room.id });
  assert.equal(inviteA.expiresAt, createdAt + 300_000);

  // Just before expiry a fresh invite works.
  h.advance(INVITE_TTL_MS - 1);
  const inviteB = h.rooms(alice, { action: 'invite', id: room.id });
  const bobJoined = h.rooms(bob, { action: 'join', invite: inviteB.invite });
  assert.equal(bobJoined.room.members.length, 2);

  // At exactly five minutes the first invite is expired, and a used invite is dead.
  h.advance(1);
  assert.equal(h.now(), createdAt + INVITE_TTL_MS);
  expectStatus(() => h.rooms(carol, { action: 'join', invite: inviteA.invite }), 404, 'not_found');
  expectStatus(() => h.rooms(carol, { action: 'join', invite: inviteB.invite }), 404, 'not_found');

  const inviteC = h.rooms(alice, { action: 'invite', id: room.id });
  h.advance(INVITE_TTL_MS - 1);
  const daveJoined = h.rooms(dave, { action: 'join', invite: inviteC.invite });
  assert.equal(daveJoined.room.members.length, 3);

  // Still alive one millisecond before the room's one-hour TTL.
  h.advance(3_000_000);
  assert.equal(h.now(), createdAt + ROOM_TTL_MS - 1);
  const beforeExpiry = h.rooms(alice, { action: 'list' }).rooms;
  assert.equal(beforeExpiry.length, 1);
  assert.equal(beforeExpiry[0].expiresAt, createdAt + ROOM_TTL_MS);
  const inviteD = h.rooms(alice, { action: 'invite', id: room.id });

  // At one hour the room is gone for everyone, including invite links still in date.
  h.advance(1);
  assert.equal(h.now(), createdAt + ROOM_TTL_MS);
  assert.deepEqual(h.rooms(alice, { action: 'list' }).rooms, []);
  assert.deepEqual(h.rooms(bob, { action: 'list' }).rooms, []);
  expectStatus(() => h.rooms(dave, { action: 'join', invite: inviteD.invite }), 404, 'not_found');
  expectStatus(() => h.rooms(alice, { action: 'chat', id: room.id, text: 'too late' }), 404, 'not_found');
  expectStatus(() => h.rooms(bob, { action: 'leave', id: room.id }), 404, 'not_found');
  expectStatus(() => h.rooms(alice, { action: 'invite', id: room.id }), 404, 'not_found');
});

test('up to 16 members and the last 100 messages are kept', () => {
  const h = createHarness();
  const alice = h.as('alice');

  const room = h.rooms(alice, { action: 'create', title: 'Crowd' }).room;
  for (let i = 1; i <= 15; i += 1) {
    const { invite } = h.rooms(alice, { action: 'invite', id: room.id });
    const joined = h.rooms(h.as(`guest${i}`), { action: 'join', invite });
    assert.equal(joined.room.members.length, i + 1);
  }
  assert.equal(h.rooms(alice, { action: 'list' }).rooms[0].members.length, 16);
  expectStatus(() => h.rooms(alice, { action: 'invite', id: room.id }), 409, 'conflict');

  // An invite issued before the room filled cannot push it past 16 members.
  const room2 = h.rooms(alice, { action: 'create', title: 'Crowd Two' }).room;
  const tokens = [];
  for (let i = 1; i <= 16; i += 1) {
    tokens.push(h.rooms(alice, { action: 'invite', id: room2.id }).invite);
  }
  for (let i = 1; i <= 15; i += 1) {
    h.rooms(h.as(`guest${i}`), { action: 'join', invite: tokens[i - 1] });
  }
  const fullRoom = h.rooms(alice, { action: 'list' }).rooms.find((r) => r.id === room2.id);
  assert.equal(fullRoom.members.length, 16);
  expectStatus(() => h.rooms(h.as('guest16'), { action: 'join', invite: tokens[15] }), 409, 'conflict');

  const chatRoom = h.rooms(alice, { action: 'create', title: 'Messages' }).room;
  let last;
  for (let i = 1; i <= 101; i += 1) {
    last = h.rooms(alice, { action: 'chat', id: chatRoom.id, text: `message ${i}` });
  }
  assert.equal(last.room.messages.length, 100);
  assert.equal(last.room.messages[0].text, 'message 2');
  assert.equal(last.room.messages[99].text, 'message 101');
  assert.equal(new Set(last.room.messages.map((m) => m.id)).size, 100);

  const longText = 'z'.repeat(500);
  const longResult = h.rooms(alice, { action: 'chat', id: chatRoom.id, text: longText });
  assert.equal(longResult.room.messages.length, 100);
  assert.equal(longResult.room.messages[99].text, longText);
  assert.equal(longResult.room.messages[0].text, 'message 3');
});

test('room and invite counts are bounded', () => {
  const h = createHarness();
  const alice = h.as('alice');

  for (let i = 0; i < 100; i += 1) {
    h.rooms(alice, { action: 'create', title: `Room ${i}` });
  }
  expectStatus(() => h.rooms(alice, { action: 'create', title: 'Overflow' }), 429, 'rate_limited');

  // Expired rooms free capacity.
  h.advance(ROOM_TTL_MS);
  const created = h.rooms(alice, { action: 'create', title: 'After expiry' });
  assert.equal(created.room.title, 'After expiry');
  assert.equal(h.rooms(alice, { action: 'list' }).rooms.length, 1);

  const h2 = createHarness();
  const alice2 = h2.as('alice');
  const room = h2.rooms(alice2, { action: 'create', title: 'Invite bound' }).room;
  const tokens = new Set();
  for (let i = 0; i < 32; i += 1) {
    const { invite } = h2.rooms(alice2, { action: 'invite', id: room.id });
    assert.match(invite, UUID_RE);
    tokens.add(invite);
  }
  assert.equal(tokens.size, 32);
  expectStatus(() => h2.rooms(alice2, { action: 'invite', id: room.id }), 429, 'rate_limited');

  // Expired outstanding invites no longer count against the bound.
  h2.advance(INVITE_TTL_MS);
  const fresh = h2.rooms(alice2, { action: 'invite', id: room.id });
  assert.ok(!tokens.has(fresh.invite));
});

test('strict bodies, exact fields, and length bounds are enforced', () => {
  const h = createHarness();
  const alice = h.as('alice');

  expectStatus(() => h.rooms(alice, null), 400, 'bad_request');
  expectStatus(() => h.rooms(alice, []), 400, 'bad_request');
  expectStatus(() => h.rooms(alice, 'list'), 400, 'bad_request');
  expectStatus(() => h.rooms(alice, {}), 400, 'bad_request');
  expectStatus(() => h.rooms(alice, { action: 7 }), 400, 'bad_request');
  expectStatus(() => h.rooms(alice, { action: 'unknown' }), 400, 'bad_request');
  expectStatus(() => h.rooms(alice, { action: 'list', extra: true }), 400, 'bad_request');

  // Titles: trimmed, non-empty, at most 60 characters.
  expectStatus(() => h.rooms(alice, { action: 'create' }), 400, 'bad_request');
  expectStatus(() => h.rooms(alice, { action: 'create', title: 'x', extra: 1 }), 400, 'bad_request');
  expectStatus(() => h.rooms(alice, { action: 'create', title: '' }), 400, 'bad_request');
  expectStatus(() => h.rooms(alice, { action: 'create', title: '   ' }), 400, 'bad_request');
  expectStatus(() => h.rooms(alice, { action: 'create', title: 42 }), 400, 'bad_request');
  expectStatus(() => h.rooms(alice, { action: 'create', title: 'x'.repeat(61) }), 400, 'bad_request');
  const maxTitle = h.rooms(alice, { action: 'create', title: ` ${'x'.repeat(60)} ` });
  assert.equal(maxTitle.room.title.length, 60);

  const room = maxTitle.room;

  // Chat text: trimmed, non-empty, at most 500 characters.
  expectStatus(() => h.rooms(alice, { action: 'chat', id: room.id }), 400, 'bad_request');
  expectStatus(() => h.rooms(alice, { action: 'chat', id: room.id, text: '' }), 400, 'bad_request');
  expectStatus(() => h.rooms(alice, { action: 'chat', id: room.id, text: '   ' }), 400, 'bad_request');
  expectStatus(() => h.rooms(alice, { action: 'chat', id: room.id, text: 123 }), 400, 'bad_request');
  expectStatus(
    () => h.rooms(alice, { action: 'chat', id: room.id, text: 'x'.repeat(501) }),
    400,
    'bad_request',
  );
  expectStatus(
    () => h.rooms(alice, { action: 'chat', id: room.id, text: 'ok', memberId: 'user-bob' }),
    400,
    'bad_request',
  );
  const maxText = h.rooms(alice, { action: 'chat', id: room.id, text: ` ${'x'.repeat(500)} ` });
  assert.equal(maxText.room.messages[0].text.length, 500);

  // Identifiers and required fields.
  expectStatus(() => h.rooms(alice, { action: 'chat', id: 123, text: 'x' }), 400, 'bad_request');
  expectStatus(() => h.rooms(alice, { action: 'chat', id: '', text: 'x' }), 400, 'bad_request');
  expectStatus(() => h.rooms(alice, { action: 'chat', id: 'missing', text: 'x' }), 404, 'not_found');
  expectStatus(() => h.rooms(alice, { action: 'invite' }), 400, 'bad_request');
  expectStatus(() => h.rooms(alice, { action: 'invite', id: room.id, extra: 1 }), 400, 'bad_request');
  expectStatus(() => h.rooms(alice, { action: 'join' }), 400, 'bad_request');
  expectStatus(() => h.rooms(alice, { action: 'join', invite: '' }), 400, 'bad_request');
  expectStatus(() => h.rooms(alice, { action: 'join', invite: 5 }), 400, 'bad_request');
  expectStatus(() => h.rooms(alice, { action: 'join', invite: 'missing-token' }), 404, 'not_found');
  expectStatus(() => h.rooms(alice, { action: 'leave' }), 400, 'bad_request');
  expectStatus(() => h.rooms(alice, { action: 'end', id: 5 }), 400, 'bad_request');
  expectStatus(
    () => h.rooms(alice, { action: 'permission', id: room.id, memberId: 'user-alice' }),
    400,
    'bad_request',
  );
  expectStatus(
    () =>
      h.rooms(alice, {
        action: 'permission',
        id: room.id,
        memberId: 'user-alice',
        canChat: 'yes',
      }),
    400,
    'bad_request',
  );
  expectStatus(
    () => h.rooms(alice, { action: 'permission', id: room.id, memberId: 'user-alice', canChat: 1 }),
    400,
    'bad_request',
  );
  expectStatus(
    () =>
      h.rooms(alice, {
        action: 'permission',
        id: room.id,
        memberId: 'user-alice',
        canChat: true,
      }),
    400,
    'bad_request',
  );
  expectStatus(
    () =>
      h.rooms(alice, {
        action: 'permission',
        id: room.id,
        memberId: 'user-unknown',
        canChat: true,
      }),
    404,
    'not_found',
  );
  expectStatus(() => h.rooms(alice, { action: 'remove', id: room.id }), 400, 'bad_request');
  expectStatus(
    () => h.rooms(alice, { action: 'remove', id: room.id, memberId: 'user-alice' }),
    400,
    'bad_request',
  );
  expectStatus(
    () => h.rooms(alice, { action: 'remove', id: room.id, memberId: 'user-unknown' }),
    404,
    'not_found',
  );
  expectStatus(
    () => h.rooms(alice, { action: 'remove', id: room.id, memberId: 9 }),
    400,
    'bad_request',
  );
});

test('site scope is re-checked on every operation and revocation takes effect at once', () => {
  const h = createHarness();
  const alice = h.as('alice');
  const bob = h.as('bob');

  const room = h.rooms(alice, { action: 'create', title: 'Scoped' }).room;
  const { invite } = h.rooms(alice, { action: 'invite', id: room.id });
  h.rooms(bob, { action: 'join', invite });
  const permitted = h.rooms(alice, {
    action: 'permission',
    id: room.id,
    memberId: 'user-bob',
    canChat: true,
  });
  assert.equal(permitted.room.members[1].canChat, true);

  h.set('bob', { allowed: new Set() });
  expectStatus(() => h.rooms(bob, { action: 'list' }), 403, 'forbidden');
  expectStatus(() => h.rooms(bob, { action: 'chat', id: room.id, text: 'blocked' }), 403, 'forbidden');
  expectStatus(() => h.rooms(bob, { action: 'leave', id: room.id }), 403, 'forbidden');
  expectStatus(() => h.rooms(bob, { action: 'create', title: 'blocked' }), 403, 'forbidden');
  // The room is untouched while Bob is denied.
  const stillThere = h.rooms(alice, { action: 'list' }).rooms[0];
  assert.equal(stillThere.members.length, 2);
  assert.equal(stillThere.messages.length, 0);

  h.set('bob', { allowed: new Set([SITE]) });
  const listed = h.rooms(bob, { action: 'list' });
  assert.equal(listed.rooms.length, 1);
  assert.equal(listed.rooms[0].selfId, 'user-bob');
  const chat = h.rooms(bob, { action: 'chat', id: room.id, text: 'back again' });
  assert.equal(chat.room.messages.length, 1);

  // Site mismatch: a user allowed on another site cannot operate here.
  h.set('bob', { allowed: new Set([OTHER_SITE]) });
  expectStatus(() => h.rooms(bob, { action: 'list' }), 403, 'forbidden');
  expectStatus(() => h.rooms(bob, { action: 'chat', id: room.id, text: 'wrong site' }), 403, 'forbidden');
});

test('returned room snapshots cannot mutate stored state', () => {
  const h = createHarness();
  const alice = h.as('alice');
  const bob = h.as('bob');

  const room = h.rooms(alice, { action: 'create', title: 'Original' }).room;
  const { invite } = h.rooms(alice, { action: 'invite', id: room.id });
  h.rooms(bob, { action: 'join', invite });
  h.rooms(alice, { action: 'permission', id: room.id, memberId: 'user-bob', canChat: true });
  h.rooms(bob, { action: 'chat', id: room.id, text: 'hello' });

  const listed = h.rooms(alice, { action: 'list' }).rooms[0];
  listed.title = 'Changed';
  listed.selfId = 'user-bob';
  listed.members[0].canChat = false;
  listed.members.push({ id: 'user-intruder', label: 'Intruder', canChat: true });
  listed.messages[0].text = 'changed';
  listed.messages.push({ id: 'fake', memberId: 'user-intruder', text: 'fake', at: 0 });

  const again = h.rooms(alice, { action: 'list' }).rooms[0];
  assert.equal(again.title, 'Original');
  assert.equal(again.selfId, 'user-alice');
  assert.equal(again.members.length, 2);
  assert.equal(again.members[0].canChat, true);
  assert.equal(again.messages.length, 1);
  assert.equal(again.messages[0].text, 'hello');
});

test('state is ephemeral per instance and does not survive a restart', () => {
  const h = createHarness();
  const alice = h.as('alice');
  const room = h.rooms(alice, { action: 'create', title: 'Ephemeral' }).room;

  const restarted = createLiveRooms({ scope: h.scope, site: SITE, now: () => h.now() });
  assert.deepEqual(restarted(alice, { action: 'list' }), { rooms: [], canHost: true });
  expectStatus(() => restarted(alice, { action: 'chat', id: room.id, text: 'hi' }), 404, 'not_found');
  expectStatus(() => restarted(alice, { action: 'end', id: room.id }), 404, 'not_found');

  // The original instance is unaffected: instances share no room state.
  assert.equal(h.rooms(alice, { action: 'list' }).rooms.length, 1);
});
