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

  const findAccount = (id) => {
    for (const account of accounts.values()) {
      if (account && account.id === id) return account;
    }
    return null;
  };
  let eligibility = (id, requestedSite) => {
    const account = findAccount(id);
    return account ? account.allowed.has(requestedSite) : false;
  };
  const eligibilityCalls = [];
  const rooms = createLiveRooms({
    scope,
    site,
    now: () => clock,
    isParticipantEligible: (id, requestedSite, now) => {
      eligibilityCalls.push({ id, site: requestedSite, now });
      return eligibility(id, requestedSite, now);
    },
  });

  return {
    rooms,
    scope,
    scopeCalls,
    eligibilityCalls,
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
    remove(key) {
      accounts.delete(key);
    },
    setEligibility(next) {
      eligibility = next;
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
  assert.equal(room.controllerId, 'user-alice');
  assert.deepEqual(room.requests, []);
  assert.equal(room.pointer, null);
  assert.deepEqual(Object.keys(room).sort(), [
    'controllerId',
    'expiresAt',
    'hostId',
    'id',
    'members',
    'messages',
    'pointer',
    'requests',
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
  listed.requests.push('user-bob');
  listed.controllerId = 'user-bob';

  const again = h.rooms(alice, { action: 'list' }).rooms[0];
  assert.equal(again.title, 'Original');
  assert.equal(again.selfId, 'user-alice');
  assert.equal(again.members.length, 2);
  assert.equal(again.members[0].canChat, true);
  assert.equal(again.messages.length, 1);
  assert.equal(again.messages[0].text, 'hello');
  assert.deepEqual(again.requests, []);
  assert.equal(again.controllerId, 'user-alice');
});

test('host-approved collaborative room control covers requests, grants, deny, reclaim, and cleanup', () => {
  const h = createHarness();
  const alice = h.as('alice');
  const bob = h.as('bob');
  const carol = h.as('carol');
  const dave = h.as('dave');

  const room = h.rooms(alice, { action: 'create', title: 'Board' }).room;
  const inviteBob = h.rooms(alice, { action: 'invite', id: room.id });
  const inviteCarol = h.rooms(alice, { action: 'invite', id: room.id });
  h.rooms(bob, { action: 'join', invite: inviteBob.invite });
  h.rooms(carol, { action: 'join', invite: inviteCarol.invite });

  // Host controls by default and can point; guests cannot point without a grant.
  const hostPoint = h.rooms(alice, { action: 'point', id: room.id, x: 10, y: 90 });
  assert.deepEqual(hostPoint.room.pointer, { x: 10, y: 90 });
  assert.deepEqual(hostPoint.room.requests, []);
  assert.equal(hostPoint.room.controllerId, 'user-alice');
  // Pointing is presentation board activity only: chat permissions and messages stay put.
  assert.deepEqual(hostPoint.room.members.map((m) => m.canChat), [true, false, false]);
  assert.equal(hostPoint.room.messages.length, 0);

  expectStatus(() => h.rooms(bob, { action: 'point', id: room.id, x: 1, y: 1 }), 403, 'forbidden');
  // Only the host may grant, deny, or reclaim.
  expectStatus(
    () => h.rooms(bob, { action: 'grant-control', id: room.id, memberId: 'user-bob' }),
    403,
    'forbidden',
  );
  expectStatus(() => h.rooms(bob, { action: 'reclaim-control', id: room.id }), 403, 'forbidden');
  // Granting without a pending request is refused even for the host.
  expectStatus(
    () => h.rooms(alice, { action: 'grant-control', id: room.id, memberId: 'user-bob' }),
    409,
    'conflict',
  );
  expectStatus(
    () => h.rooms(alice, { action: 'deny-control', id: room.id, memberId: 'user-bob' }),
    409,
    'conflict',
  );
  expectStatus(
    () => h.rooms(alice, { action: 'grant-control', id: room.id, memberId: 'user-dave' }),
    404,
    'not_found',
  );

  // Two guests request; both are pending and deduplicated, and neither controls yet.
  const bobRequest = h.rooms(bob, { action: 'request-control', id: room.id });
  assert.deepEqual(bobRequest.room.requests, ['user-bob']);
  const carolRequest = h.rooms(carol, { action: 'request-control', id: room.id });
  assert.deepEqual(carolRequest.room.requests, ['user-bob', 'user-carol']);
  const bobAgain = h.rooms(bob, { action: 'request-control', id: room.id });
  assert.deepEqual(bobAgain.room.requests, ['user-bob', 'user-carol']);
  expectStatus(() => h.rooms(bob, { action: 'point', id: room.id, x: 5, y: 5 }), 403, 'forbidden');
  assert.equal(h.rooms(carol, { action: 'list' }).rooms[0].controllerId, 'user-alice');

  // Host denies Carol's request; only Bob remains pending and still cannot point.
  const denied = h.rooms(alice, {
    action: 'deny-control',
    id: room.id,
    memberId: 'user-carol',
  });
  assert.deepEqual(denied.room.requests, ['user-bob']);
  assert.equal(denied.room.controllerId, 'user-alice');
  expectStatus(() => h.rooms(carol, { action: 'point', id: room.id, x: 5, y: 5 }), 403, 'forbidden');

  // Granting after a pending request transfers control, clears the pointer, and
  // everyone, including Carol, sees the latest approved state.
  const granted = h.rooms(alice, {
    action: 'grant-control',
    id: room.id,
    memberId: 'user-bob',
  });
  assert.equal(granted.room.controllerId, 'user-bob');
  assert.deepEqual(granted.room.requests, []);
  assert.equal(granted.room.pointer, null);
  const carolView = h.rooms(carol, { action: 'list' }).rooms[0];
  assert.equal(carolView.controllerId, 'user-bob');
  assert.deepEqual(carolView.requests, []);
  assert.equal(carolView.pointer, null);

  // The new controller points; previous controller and other guests cannot point.
  const bobPoint = h.rooms(bob, { action: 'point', id: room.id, x: 0, y: 100 });
  assert.deepEqual(bobPoint.room.pointer, { x: 0, y: 100 });
  assert.deepEqual(h.rooms(carol, { action: 'list' }).rooms[0].pointer, { x: 0, y: 100 });
  expectStatus(
    () => h.rooms(alice, { action: 'point', id: room.id, x: 50, y: 50 }),
    403,
    'forbidden',
  );
  expectStatus(() => h.rooms(carol, { action: 'point', id: room.id, x: 50, y: 50 }), 403, 'forbidden');

  // Coordinates are integers from 0 through 100 inclusive.
  expectStatus(() => h.rooms(bob, { action: 'point', id: room.id, x: -1, y: 0 }), 400, 'bad_request');
  expectStatus(() => h.rooms(bob, { action: 'point', id: room.id, x: 101, y: 0 }), 400, 'bad_request');
  expectStatus(() => h.rooms(bob, { action: 'point', id: room.id, x: 0, y: 1.5 }), 400, 'bad_request');
  expectStatus(() => h.rooms(bob, { action: 'point', id: room.id, x: '1', y: 0 }), 400, 'bad_request');
  expectStatus(
    () => h.rooms(bob, { action: 'point', id: room.id, x: 1, y: 2, extra: true }),
    400,
    'bad_request',
  );
  assert.deepEqual(h.rooms(bob, { action: 'point', id: room.id, x: 100, y: 0 }).room.pointer, {
    x: 100,
    y: 0,
  });

  // A guest cancellation clears their own pending request without touching control.
  h.rooms(carol, { action: 'request-control', id: room.id });
  h.rooms(bob, { action: 'point', id: room.id, x: 42, y: 42 });
  // Bob already controls; requesting again is a conflict, as is host requesting.
  expectStatus(() => h.rooms(bob, { action: 'request-control', id: room.id }), 409, 'conflict');
  expectStatus(() => h.rooms(alice, { action: 'request-control', id: room.id }), 409, 'conflict');
  const carolCancel = h.rooms(carol, { action: 'cancel-control', id: room.id });
  assert.deepEqual(carolCancel.room.requests, []);
  assert.equal(carolCancel.room.controllerId, 'user-bob');
  assert.deepEqual(carolCancel.room.pointer, { x: 42, y: 42 });
  // Cancelling with nothing pending or controlled is a conflict.
  expectStatus(() => h.rooms(carol, { action: 'cancel-control', id: room.id }), 409, 'conflict');

  // A guest cancelling their own floor yields it back to the host and clears the pointer.
  h.rooms(bob, { action: 'point', id: room.id, x: 7, y: 8 });
  const yielded = h.rooms(bob, { action: 'cancel-control', id: room.id });
  assert.equal(yielded.room.controllerId, 'user-alice');
  assert.equal(yielded.room.pointer, null);
  assert.deepEqual(yielded.room.requests, []);
  assert.deepEqual(h.rooms(alice, { action: 'point', id: room.id, x: 1, y: 2 }).room.pointer, {
    x: 1,
    y: 2,
  });

  // Reclaim by the host from an active guest controller clears the pointer.
  h.rooms(carol, { action: 'request-control', id: room.id });
  h.rooms(alice, { action: 'grant-control', id: room.id, memberId: 'user-carol' });
  h.rooms(carol, { action: 'point', id: room.id, x: 60, y: 70 });
  // Reclaim also clears the host's own pointer state.
  h.rooms(alice, { action: 'reclaim-control', id: room.id });
  const reclaimed = h.rooms(alice, { action: 'point', id: room.id, x: 33, y: 44 });
  assert.equal(reclaimed.room.controllerId, 'user-alice');
  assert.deepEqual(reclaimed.room.pointer, { x: 33, y: 44 });
  const reclaimedAgain = h.rooms(alice, { action: 'reclaim-control', id: room.id });
  assert.equal(reclaimedAgain.room.controllerId, 'user-alice');
  assert.equal(reclaimedAgain.room.pointer, null);

  // Removal: pending request cleared, and control returns to the host with pointer cleared.
  h.rooms(bob, { action: 'request-control', id: room.id });
  h.rooms(alice, { action: 'grant-control', id: room.id, memberId: 'user-bob' });
  h.rooms(bob, { action: 'point', id: room.id, x: 11, y: 22 });
  h.rooms(carol, { action: 'request-control', id: room.id });
  const removed = h.rooms(alice, { action: 'remove', id: room.id, memberId: 'user-bob' });
  assert.equal(removed.room.controllerId, 'user-alice');
  assert.equal(removed.room.pointer, null);
  assert.deepEqual(removed.room.requests, ['user-carol']);

  // Removal of a guest who only has a pending request clears that request.
  const removedPending = h.rooms(alice, { action: 'remove', id: room.id, memberId: 'user-carol' });
  assert.deepEqual(removedPending.room.requests, []);
  assert.equal(removedPending.room.controllerId, 'user-alice');

  // Leave: a pending guest leaving clears their request.
  const room2 = h.rooms(alice, { action: 'create', title: 'Board Two' }).room;
  const invB = h.rooms(alice, { action: 'invite', id: room2.id });
  const invC = h.rooms(alice, { action: 'invite', id: room2.id });
  h.rooms(bob, { action: 'join', invite: invB.invite });
  h.rooms(carol, { action: 'join', invite: invC.invite });
  h.rooms(bob, { action: 'request-control', id: room2.id });
  h.rooms(carol, { action: 'request-control', id: room2.id });
  h.rooms(bob, { action: 'leave', id: room2.id });
  assert.deepEqual(h.rooms(alice, { action: 'list' }).rooms.find((r) => r.id === room2.id).requests, [
    'user-carol',
  ]);

  // Leave while controlling: control returns to the host and the pointer is cleared.
  h.rooms(alice, { action: 'grant-control', id: room2.id, memberId: 'user-carol' });
  h.rooms(carol, { action: 'point', id: room2.id, x: 80, y: 80 });
  h.rooms(carol, { action: 'leave', id: room2.id });
  const afterLeave = h.rooms(alice, { action: 'list' }).rooms.find((r) => r.id === room2.id);
  assert.equal(afterLeave.controllerId, 'user-alice');
  assert.equal(afterLeave.pointer, null);
  assert.deepEqual(afterLeave.requests, []);

  // Non-members cannot use any control action.
  expectStatus(() => h.rooms(dave, { action: 'request-control', id: room2.id }), 404, 'not_found');
  expectStatus(() => h.rooms(dave, { action: 'cancel-control', id: room2.id }), 404, 'not_found');
  expectStatus(() => h.rooms(dave, { action: 'point', id: room2.id, x: 1, y: 1 }), 404, 'not_found');
  expectStatus(() => h.rooms(dave, { action: 'reclaim-control', id: room2.id }), 404, 'not_found');

  // Missing or malformed bodies are rejected.
  expectStatus(() => h.rooms(alice, { action: 'request-control' }), 400, 'bad_request');
  expectStatus(() => h.rooms(alice, { action: 'cancel-control' }), 400, 'bad_request');
  expectStatus(() => h.rooms(alice, { action: 'reclaim-control', id: room2.id, x: 1 }), 400, 'bad_request');
  expectStatus(
    () => h.rooms(alice, { action: 'grant-control', id: room2.id }),
    400,
    'bad_request',
  );
  expectStatus(
    () => h.rooms(alice, { action: 'deny-control', id: room2.id }),
    400,
    'bad_request',
  );
  expectStatus(
    () => h.rooms(alice, { action: 'point', id: room2.id, x: 1 }),
    400,
    'bad_request',
  );

  // Returned pointer snapshots cannot mutate stored state.
  const snap = h.rooms(alice, { action: 'point', id: room2.id, x: 20, y: 30 }).room;
  snap.pointer.x = 99;
  snap.requests.push('user-bob');
  snap.controllerId = 'user-carol';
  const fresh = h.rooms(alice, { action: 'list' }).rooms.find((r) => r.id === room2.id);
  assert.deepEqual(fresh.pointer, { x: 20, y: 30 });
  assert.deepEqual(fresh.requests, []);
  assert.equal(fresh.controllerId, 'user-alice');
});

test('requesting while already controller conflicts', () => {
  const h = createHarness();
  const alice = h.as('alice');
  const bob = h.as('bob');
  const room = h.rooms(alice, { action: 'create', title: 'Conflict' }).room;
  const inv = h.rooms(alice, { action: 'invite', id: room.id });
  h.rooms(bob, { action: 'join', invite: inv.invite });
  h.rooms(bob, { action: 'request-control', id: room.id });
  h.rooms(alice, { action: 'grant-control', id: room.id, memberId: 'user-bob' });
  expectStatus(() => h.rooms(bob, { action: 'request-control', id: room.id }), 409, 'conflict');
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

test('console session stats count admins and de-duplicate joined viewers across rooms', () => {
  const h = createHarness();
  const alice = h.as('alice');
  const bob = h.as('bob');
  const carol = h.as('carol');
  const dave = h.as('dave');
  h.set('bob', { admin: true });

  const aliceRoom = h.rooms(alice, { action: 'create', title: 'Alice board' }).room;
  const bobRoom = h.rooms(bob, { action: 'create', title: 'Bob board' }).room;
  const initial = h.rooms.consoleSessionStats(alice);
  assert.deepEqual(initial, { groups: 2, participants: 2, guests: null });
  assert.deepEqual(Object.keys(initial), ['groups', 'participants', 'guests']);
  assert.deepEqual(h.rooms.consoleSessionStats(bob), initial);

  // Carol joins both rooms, but is one unique participant in the total.
  const inviteAlice = h.rooms(alice, { action: 'invite', id: aliceRoom.id }).invite;
  const inviteBob = h.rooms(bob, { action: 'invite', id: bobRoom.id }).invite;
  h.rooms(carol, { action: 'join', invite: inviteAlice });
  h.rooms(carol, { action: 'join', invite: inviteBob });
  assert.deepEqual(h.rooms.consoleSessionStats(alice), {
    groups: 2,
    participants: 3,
    guests: null,
  });

  const inviteDave = h.rooms(alice, { action: 'invite', id: aliceRoom.id }).invite;
  h.rooms(dave, { action: 'join', invite: inviteDave });
  assert.deepEqual(h.rooms.consoleSessionStats(bob), {
    groups: 2,
    participants: 4,
    guests: null,
  });

  // A joined viewer is not an admin and receives no session stats.
  assert.deepEqual(h.rooms.consoleSessionStats(carol), {
    groups: null,
    participants: null,
    guests: null,
  });
});

test('console session stats require a current configured admin on the configured site', () => {
  const h = createHarness();
  const alice = h.as('alice');
  const bob = h.as('bob');
  const room = h.rooms(alice, { action: 'create', title: 'Scoped stats' }).room;
  const { invite } = h.rooms(alice, { action: 'invite', id: room.id });
  h.rooms(h.as('carol'), { action: 'join', invite });

  const unavailable = { groups: null, participants: null, guests: null };
  const before = h.scopeCalls.length;
  assert.deepEqual(h.rooms.consoleSessionStats(alice), {
    groups: 1,
    participants: 2,
    guests: null,
  });
  assert.equal(h.scopeCalls.length, before + 1);

  // Non-admin, missing identity, unknown member, or wrong site: nulls, never fabricated zeros.
  assert.deepEqual(h.rooms.consoleSessionStats(bob), unavailable);
  assert.deepEqual(h.rooms.consoleSessionStats(h.as('nobody')), unavailable);
  assert.deepEqual(h.rooms.consoleSessionStats({ key: 'unknown' }), unavailable);
  assert.deepEqual(h.rooms.consoleSessionStats(null), unavailable);
  assert.deepEqual(h.rooms.consoleSessionStats(h.as('mallory')), unavailable);
  h.set('mallory', { admin: true });
  assert.deepEqual(h.rooms.consoleSessionStats(h.as('mallory')), unavailable);

  // Admin status and site access are checked on every query.
  h.set('bob', { admin: true });
  assert.deepEqual(h.rooms.consoleSessionStats(bob), {
    groups: 1,
    participants: 2,
    guests: null,
  });
  h.set('bob', { admin: false });
  assert.deepEqual(h.rooms.consoleSessionStats(bob), unavailable);

  h.set('alice', { allowed: new Set() });
  assert.deepEqual(h.rooms.consoleSessionStats(alice), unavailable);
  h.set('alice', { allowed: new Set([OTHER_SITE]) });
  assert.deepEqual(h.rooms.consoleSessionStats(alice), unavailable);

  // Without a configured room site, even an admin gets nulls.
  const disabled = createHarness({ site: '' });
  assert.deepEqual(disabled.rooms.consoleSessionStats(disabled.as('alice')), unavailable);
  const unset = createHarness({ site: null });
  assert.deepEqual(unset.rooms.consoleSessionStats(unset.as('alice')), unavailable);

  // Scope failures are inaccessible rather than an empty live session list.
  const denied = createLiveRooms({
    scope: () => {
      throw Object.assign(new Error('no membership'), { status: 403 });
    },
    site: SITE,
    now: () => BASE_TIME,
  });
  assert.deepEqual(denied.consoleSessionStats(h.as('alice')), unavailable);
});

test('console session stats purge expired rooms at query time and track leave and end', () => {
  const h = createHarness();
  const alice = h.as('alice');
  const bob = h.as('bob');
  const carol = h.as('carol');

  const room = h.rooms(alice, { action: 'create', title: 'Live counts' }).room;
  const inviteBob = h.rooms(alice, { action: 'invite', id: room.id }).invite;
  const inviteCarol = h.rooms(alice, { action: 'invite', id: room.id }).invite;
  h.rooms(bob, { action: 'join', invite: inviteBob });
  h.rooms(carol, { action: 'join', invite: inviteCarol });
  assert.deepEqual(h.rooms.consoleSessionStats(alice), {
    groups: 1,
    participants: 3,
    guests: null,
  });

  h.rooms(bob, { action: 'leave', id: room.id });
  assert.deepEqual(h.rooms.consoleSessionStats(alice), {
    groups: 1,
    participants: 2,
    guests: null,
  });

  h.rooms(alice, { action: 'end', id: room.id });
  assert.deepEqual(h.rooms.consoleSessionStats(alice), {
    groups: 0,
    participants: 0,
    guests: null,
  });

  // The stats query itself purges rooms whose TTL has elapsed.
  const timed = h.rooms(alice, { action: 'create', title: 'Timed stats' }).room;
  const timedInvite = h.rooms(alice, { action: 'invite', id: timed.id }).invite;
  h.rooms(carol, { action: 'join', invite: timedInvite });
  assert.deepEqual(h.rooms.consoleSessionStats(alice), {
    groups: 1,
    participants: 2,
    guests: null,
  });
  h.advance(ROOM_TTL_MS - 1);
  assert.deepEqual(h.rooms.consoleSessionStats(alice), {
    groups: 1,
    participants: 2,
    guests: null,
  });
  h.advance(1);
  assert.deepEqual(h.rooms.consoleSessionStats(alice), {
    groups: 0,
    participants: 0,
    guests: null,
  });
  assert.deepEqual(h.rooms(alice, { action: 'list' }).rooms, []);

  // A host leaving ends the room and clears its membership from stats.
  const hostRoom = h.rooms(alice, { action: 'create', title: 'Host leaves' }).room;
  const hostInvite = h.rooms(alice, { action: 'invite', id: hostRoom.id }).invite;
  h.rooms(bob, { action: 'join', invite: hostInvite });
  assert.deepEqual(h.rooms.consoleSessionStats(alice), {
    groups: 1,
    participants: 2,
    guests: null,
  });
  h.rooms(alice, { action: 'leave', id: hostRoom.id });
  assert.deepEqual(h.rooms.consoleSessionStats(alice), {
    groups: 0,
    participants: 0,
    guests: null,
  });
});

test('console session stats exclude revoked and missing participants and restore eligibility', () => {
  const h = createHarness();
  const alice = h.as('alice');
  const bob = h.as('bob');
  const carol = h.as('carol');

  const room = h.rooms(alice, { action: 'create', title: 'Eligibility' }).room;
  const inviteBob = h.rooms(alice, { action: 'invite', id: room.id }).invite;
  const inviteCarol = h.rooms(alice, { action: 'invite', id: room.id }).invite;
  h.rooms(bob, { action: 'join', invite: inviteBob });
  h.rooms(carol, { action: 'join', invite: inviteCarol });

  const before = h.eligibilityCalls.length;
  assert.deepEqual(h.rooms.consoleSessionStats(alice), {
    groups: 1,
    participants: 3,
    guests: null,
  });
  const calls = h.eligibilityCalls.slice(before);
  assert.deepEqual(
    calls.map((call) => call.id).sort(),
    ['user-alice', 'user-bob', 'user-carol'],
  );
  assert.ok(calls.every((call) => call.site === SITE && call.now === h.now()));

  // Revoking site access removes the participant from live stats but leaves the
  // room's stored membership intact so restoring access restores eligibility.
  h.set('bob', { allowed: new Set() });
  assert.deepEqual(h.rooms.consoleSessionStats(alice), {
    groups: 1,
    participants: 2,
    guests: null,
  });
  expectStatus(() => h.rooms(bob, { action: 'list' }), 403, 'forbidden');
  assert.equal(h.rooms(alice, { action: 'list' }).rooms[0].members.length, 3);

  h.set('bob', { allowed: new Set([SITE]) });
  assert.deepEqual(h.rooms.consoleSessionStats(alice), {
    groups: 1,
    participants: 3,
    guests: null,
  });
  assert.equal(h.rooms(bob, { action: 'list' }).rooms.length, 1);

  // A member removed from the configured membership map is missing, not active.
  h.remove('carol');
  assert.deepEqual(h.rooms.consoleSessionStats(alice), {
    groups: 1,
    participants: 2,
    guests: null,
  });
  // Expired rooms are purged before eligibility is consulted.
  h.advance(ROOM_TTL_MS);
  const expiredBefore = h.eligibilityCalls.length;
  assert.deepEqual(h.rooms.consoleSessionStats(alice), {
    groups: 0,
    participants: 0,
    guests: null,
  });
  assert.equal(h.eligibilityCalls.length, expiredBefore);
});

test('console session stats deduplicate ids before checking eligibility once per member', () => {
  const h = createHarness();
  const alice = h.as('alice');
  const bob = h.as('bob');
  const carol = h.as('carol');

  const roomA = h.rooms(alice, { action: 'create', title: 'Room A' }).room;
  const roomB = h.rooms(alice, { action: 'create', title: 'Room B' }).room;
  const inviteBobA = h.rooms(alice, { action: 'invite', id: roomA.id }).invite;
  const inviteBobB = h.rooms(alice, { action: 'invite', id: roomB.id }).invite;
  const inviteCarolA = h.rooms(alice, { action: 'invite', id: roomA.id }).invite;
  const inviteCarolB = h.rooms(alice, { action: 'invite', id: roomB.id }).invite;
  h.rooms(bob, { action: 'join', invite: inviteBobA });
  h.rooms(bob, { action: 'join', invite: inviteBobB });
  h.rooms(carol, { action: 'join', invite: inviteCarolA });
  h.rooms(carol, { action: 'join', invite: inviteCarolB });

  const before = h.eligibilityCalls.length;
  assert.deepEqual(h.rooms.consoleSessionStats(alice), {
    groups: 2,
    participants: 3,
    guests: null,
  });
  const calls = h.eligibilityCalls.slice(before);
  assert.equal(calls.length, 3);
  assert.deepEqual(
    calls.map((call) => call.id).sort(),
    ['user-alice', 'user-bob', 'user-carol'],
  );

  // Revoking Carol removes one unique participant even though she is in two rooms.
  h.set('carol', { allowed: new Set([OTHER_SITE]) });
  assert.deepEqual(h.rooms.consoleSessionStats(alice), {
    groups: 2,
    participants: 2,
    guests: null,
  });
  h.set('carol', { allowed: new Set([SITE]) });
  assert.deepEqual(h.rooms.consoleSessionStats(alice), {
    groups: 2,
    participants: 3,
    guests: null,
  });
});

test('console session stats return unavailable participants for missing, throwing, and malformed resolvers', () => {
  const h = createHarness();
  const alice = h.as('alice');
  const bob = h.as('bob');

  const room = h.rooms(alice, { action: 'create', title: 'Resolver failures' }).room;
  const inviteBob = h.rooms(alice, { action: 'invite', id: room.id }).invite;
  h.rooms(bob, { action: 'join', invite: inviteBob });

  const unavailableParticipants = { groups: 1, participants: null, guests: null };
  h.setEligibility(() => {
    throw new Error('membership lookup failed');
  });
  assert.deepEqual(h.rooms.consoleSessionStats(alice), unavailableParticipants);

  // Results are not cached: the next query uses the current resolver outcome.
  h.setEligibility((id, requestedSite) => id === 'user-alice' && requestedSite === SITE);
  assert.deepEqual(h.rooms.consoleSessionStats(alice), {
    groups: 1,
    participants: 1,
    guests: null,
  });

  for (const malformed of [undefined, null, 'yes', 1, {}, Promise.resolve(true)]) {
    h.setEligibility(() => malformed);
    assert.deepEqual(h.rooms.consoleSessionStats(alice), unavailableParticipants);
  }
  h.setEligibility((id) => (id === 'user-alice' ? true : undefined));
  assert.deepEqual(h.rooms.consoleSessionStats(alice), unavailableParticipants);

  // A missing resolver option is unavailable rather than an unfiltered count.
  const noResolver = createLiveRooms({ scope: h.scope, site: SITE, now: () => h.now() });
  const noResolverRoom = noResolver(alice, { action: 'create', title: 'No resolver' }).room;
  const noResolverInvite = noResolver(alice, { action: 'invite', id: noResolverRoom.id }).invite;
  noResolver(bob, { action: 'join', invite: noResolverInvite });
  assert.deepEqual(noResolver.consoleSessionStats(alice), unavailableParticipants);

  const malformedResolver = createLiveRooms({
    scope: h.scope,
    site: SITE,
    now: () => h.now(),
    isParticipantEligible: 'not-a-function',
  });
  const malformedRoom = malformedResolver(alice, { action: 'create', title: 'Bad resolver' }).room;
  const malformedInvite = malformedResolver(alice, { action: 'invite', id: malformedRoom.id }).invite;
  malformedResolver(bob, { action: 'join', invite: malformedInvite });
  assert.deepEqual(malformedResolver.consoleSessionStats(alice), unavailableParticipants);
});

test('console session stats caller denial does not invoke the eligibility resolver', () => {
  const h = createHarness();
  const alice = h.as('alice');
  const bob = h.as('bob');

  const room = h.rooms(alice, { action: 'create', title: 'Denied callers' }).room;
  const inviteBob = h.rooms(alice, { action: 'invite', id: room.id }).invite;
  h.rooms(bob, { action: 'join', invite: inviteBob });

  const unavailable = { groups: null, participants: null, guests: null };
  const before = h.eligibilityCalls.length;
  assert.deepEqual(h.rooms.consoleSessionStats(bob), unavailable);
  assert.deepEqual(h.rooms.consoleSessionStats(h.as('mallory')), unavailable);
  assert.deepEqual(h.rooms.consoleSessionStats(h.as('nobody')), unavailable);
  assert.deepEqual(h.rooms.consoleSessionStats(null), unavailable);
  assert.equal(h.eligibilityCalls.length, before);

  h.set('alice', { allowed: new Set([OTHER_SITE]) });
  assert.deepEqual(h.rooms.consoleSessionStats(alice), unavailable);
  assert.equal(h.eligibilityCalls.length, before);
});
