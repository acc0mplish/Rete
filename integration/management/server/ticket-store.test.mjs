import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openTicketStore } from './ticket-store.mjs';

const SITE = 'support-site-a';
const START = 1_800_000_000_000;
const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const CODE_TTL = 5 * MINUTE;

const ALICE = Object.freeze({ id: 'advisor-alice', site: SITE });
const BOB = Object.freeze({ id: 'advisor-bob', site: SITE });

const PERMISSION_KEYS = [
  'allowViewScreen',
  'allowMouseKeyboard',
  'allowFileClipboard',
  'enablePrivacyScreen',
];
const NO_GRANTS = Object.freeze({
  allowViewScreen: false,
  allowMouseKeyboard: false,
  allowFileClipboard: false,
  enablePrivacyScreen: false,
});
const VIEW_ONLY = Object.freeze({
  allowViewScreen: true,
  allowMouseKeyboard: false,
  allowFileClipboard: false,
  enablePrivacyScreen: false,
});
const FULL_ACCESS = Object.freeze({
  allowViewScreen: true,
  allowMouseKeyboard: true,
  allowFileClipboard: true,
  enablePrivacyScreen: true,
});

const TOPICS = ['apple', 'banana', 'peach', 'grape', 'pineapple'];
const STATES = ['waiting', 'assigned', 'active', 'cancelled', 'closed', 'expired'];
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function createHarness(t) {
  let current = START;
  const clock = {
    now: () => current,
    advance(ms) {
      current += ms;
    },
  };
  const dir = mkdtempSync(join(tmpdir(), 'rete-ticket-store-'));
  const filename = join(dir, 'tickets.sqlite');
  let store = openTicketStore({
    filename,
    site: SITE,
    now: clock.now,
    members: [ALICE, BOB],
  });
  t.after(() => {
    try {
      store.close();
    } catch {
      // Cleanup only.
    }
    rmSync(dir, { recursive: true, force: true });
  });
  return {
    clock,
    filename,
    get store() {
      return store;
    },
    reopen() {
      store.close();
      store = openTicketStore({
        filename,
        site: SITE,
        now: clock.now,
        members: [ALICE, BOB],
      });
      return store;
    },
  };
}

function customerTicket(store, body) {
  const reply = store.customer(body);
  assert.equal(typeof reply, 'object');
  assert.ok(reply && reply.ticket, 'customer reply must contain {ticket}');
  return reply.ticket;
}

function advisorTicket(store, actor, body) {
  const reply = store.advisor(actor, body);
  assert.equal(typeof reply, 'object');
  assert.ok(reply && reply.ticket, 'advisor reply must contain {ticket}');
  return reply.ticket;
}

function createTicket(store, key, overrides = {}) {
  return customerTicket(store, {
    action: 'create',
    key,
    topic: 'apple',
    agentCode: '',
    ...overrides,
  });
}

function issue(store, key, permissions) {
  return customerTicket(store, { action: 'issue', key, permissions });
}

function claim(store, actor, ticket) {
  return advisorTicket(store, actor, {
    action: 'claim',
    id: ticket.id,
    version: ticket.version,
  });
}

function start(store, actor, ticket) {
  return advisorTicket(store, actor, {
    action: 'start',
    id: ticket.id,
    version: ticket.version,
  });
}

function close(store, actor, ticket) {
  return advisorTicket(store, actor, {
    action: 'close',
    id: ticket.id,
    version: ticket.version,
  });
}

function expectFailure(run) {
  let error;
  try {
    run();
  } catch (caught) {
    error = caught;
  }
  assert.ok(error instanceof Error, 'expected the operation to throw an Error');
  assert.ok(
    [400, 404, 409, 429].includes(error.status),
    `unexpected error status: ${String(error.status)}`,
  );
  return error;
}

function assertValidTicket(ticket, { key } = {}) {
  assert.ok(ticket && typeof ticket === 'object');
  assert.match(ticket.id, UUID_RE, 'ticket id must be a server-generated UUID');
  if (key !== undefined) {
    assert.notEqual(ticket.id, key, 'ticket id must be distinct from the customer key');
    assert.ok(!JSON.stringify(ticket).includes(key), 'the customer key must not be returned');
  }
  assert.ok(TOPICS.includes(ticket.topic), `unexpected topic: ${String(ticket.topic)}`);
  assert.ok(STATES.includes(ticket.state), `unexpected state: ${String(ticket.state)}`);
  assert.ok(Number.isInteger(ticket.version) && ticket.version >= 1);
  assert.ok(Number.isInteger(ticket.createdAt));
  assert.ok(Number.isInteger(ticket.expiresAt));
  assert.equal(ticket.expiresAt, ticket.createdAt + DAY, 'tickets live for 24 hours');
  assert.ok(ticket.ownerId === null || typeof ticket.ownerId === 'string');
  assert.ok(ticket.code === null || typeof ticket.code === 'string');
  assert.ok(ticket.codeExpiresAt === null || Number.isInteger(ticket.codeExpiresAt));
  assert.equal(
    ticket.code === null,
    ticket.codeExpiresAt === null,
    'code and codeExpiresAt must be present or absent together',
  );
  if (ticket.code !== null) {
    assert.match(ticket.code, /^\d{8}$/, 'support codes are eight digits');
  }
  const permissions = ticket.permissions;
  assert.equal(typeof permissions, 'object');
  assert.notEqual(permissions, null);
  assert.deepEqual(Object.keys(permissions).sort(), [...PERMISSION_KEYS].sort());
  for (const name of PERMISSION_KEYS) {
    assert.equal(typeof permissions[name], 'boolean', `${name} must be boolean`);
  }
  return ticket;
}

function assertAdvanced(before, after) {
  assert.ok(after.version > before.version, 'mutations must advance the ticket version');
}

test('create is idempotent and returns the customer-safe ticket shape', (t) => {
  const h = createHarness(t);
  const key = randomUUID();
  const request = { action: 'create', key, topic: 'apple', agentCode: '' };

  const created = customerTicket(h.store, request);
  assertValidTicket(created, { key });
  assert.equal(created.topic, 'apple');
  assert.equal(created.state, 'waiting');
  assert.equal(created.createdAt, h.clock.now());
  assert.equal(created.expiresAt, h.clock.now() + DAY);
  assert.equal(created.ownerId, null);
  assert.equal(created.code, null);
  assert.equal(created.codeExpiresAt, null);
  assert.deepEqual(created.permissions, NO_GRANTS);

  const retry = customerTicket(h.store, { ...request });
  assert.deepEqual(retry, created, 'retrying create with the same key is idempotent');

  h.clock.advance(1_234);
  const delayedRetry = customerTicket(h.store, { ...request });
  assert.deepEqual(delayedRetry, created, 'a retry must not recreate or extend the ticket');
  assertValidTicket(delayedRetry, { key });
});

test('customer keys isolate tickets from one another', (t) => {
  const h = createHarness(t);
  const keyA = randomUUID();
  const keyB = randomUUID();
  const a = createTicket(h.store, keyA, { topic: 'apple' });
  const b = createTicket(h.store, keyB, { topic: 'banana' });
  assert.notEqual(a.id, b.id);

  const unknownKey = randomUUID();
  expectFailure(() => h.store.customer({ action: 'status', key: unknownKey }));
  expectFailure(() => h.store.customer({ action: 'cancel', key: unknownKey }));

  const cancelledB = customerTicket(h.store, { action: 'cancel', key: keyB });
  assertValidTicket(cancelledB, { key: keyB });
  assert.equal(cancelledB.id, b.id);
  assert.equal(cancelledB.state, 'cancelled');

  const unchangedA = customerTicket(h.store, { action: 'status', key: keyA });
  assertValidTicket(unchangedA, { key: keyA });
  assert.equal(unchangedA.id, a.id);
  assert.equal(unchangedA.state, 'waiting');
  assert.equal(unchangedA.ownerId, null);
  assert.equal(unchangedA.version, a.version);

  const bStatus = customerTicket(h.store, { action: 'status', key: keyB });
  assert.equal(bStatus.id, b.id);
  assert.equal(bStatus.state, 'cancelled');
});

test('an invitation auto-assigns a ticket and can be used only once', (t) => {
  const h = createHarness(t);
  const invitation = h.store.advisor(ALICE, { action: 'invite' });
  assert.equal(typeof invitation.agentCode, 'string');
  assert.match(invitation.agentCode, /^\d{6}$/, 'invitation codes are six digits');
  assert.ok(Number.isInteger(invitation.expiresAt));
  assert.ok(invitation.expiresAt > h.clock.now());

  const key = randomUUID();
  const assigned = createTicket(h.store, key, {
    topic: 'peach',
    agentCode: invitation.agentCode,
  });
  assertValidTicket(assigned, { key });
  assert.equal(assigned.state, 'assigned');
  assert.equal(assigned.ownerId, ALICE.id);
  assert.deepEqual(assigned.permissions, NO_GRANTS);

  const secondKey = randomUUID();
  expectFailure(() =>
    createTicket(h.store, secondKey, {
      topic: 'grape',
      agentCode: invitation.agentCode,
    }),
  );
  expectFailure(() => h.store.customer({ action: 'status', key: secondKey }));

  const secondInvitation = h.store.advisor(ALICE, { action: 'invite' });
  assert.match(secondInvitation.agentCode, /^\d{6}$/);
  assert.ok(secondInvitation.expiresAt > h.clock.now());
  h.clock.advance(secondInvitation.expiresAt - h.clock.now() + 1);
  expectFailure(() =>
    createTicket(h.store, randomUUID(), {
      topic: 'pineapple',
      agentCode: secondInvitation.agentCode,
    }),
  );
});

test('duplicate claims conflict and preserve the first owner', (t) => {
  const h = createHarness(t);
  const key = randomUUID();
  const waiting = createTicket(h.store, key);
  const claimed = claim(h.store, ALICE, waiting);

  assertValidTicket(claimed, { key });
  assert.equal(claimed.state, 'assigned');
  assert.equal(claimed.ownerId, ALICE.id);
  assertAdvanced(waiting, claimed);

  expectFailure(() =>
    advisorTicket(h.store, BOB, {
      action: 'claim',
      id: claimed.id,
      version: claimed.version,
    }),
  );
  expectFailure(() =>
    advisorTicket(h.store, ALICE, {
      action: 'claim',
      id: claimed.id,
      version: claimed.version,
    }),
  );

  const current = customerTicket(h.store, { action: 'status', key });
  assert.equal(current.state, 'assigned');
  assert.equal(current.ownerId, ALICE.id);
  assert.equal(current.version, claimed.version);
});

test('mutations reject stale versions', (t) => {
  const h = createHarness(t);
  const key = randomUUID();
  const waiting = createTicket(h.store, key);
  const claimed = claim(h.store, ALICE, waiting);

  const issued = issue(h.store, key, VIEW_ONLY);
  assertAdvanced(claimed, issued);

  expectFailure(() =>
    advisorTicket(h.store, ALICE, {
      action: 'start',
      id: issued.id,
      version: claimed.version,
    }),
  );

  const active = start(h.store, ALICE, issued);
  assert.equal(active.state, 'active');
  assertAdvanced(issued, active);

  expectFailure(() =>
    advisorTicket(h.store, ALICE, {
      action: 'close',
      id: active.id,
      version: issued.version,
    }),
  );
  expectFailure(() =>
    advisorTicket(h.store, ALICE, {
      action: 'handoff',
      id: active.id,
      version: issued.version,
      to: BOB.id,
    }),
  );

  const closed = close(h.store, ALICE, active);
  assert.equal(closed.state, 'closed');
  assertAdvanced(active, closed);

  expectFailure(() =>
    advisorTicket(h.store, ALICE, {
      action: 'close',
      id: closed.id,
      version: active.version,
    }),
  );
});

test('invalid permission objects are rejected without changing the ticket', (t) => {
  const h = createHarness(t);
  const key = randomUUID();
  const waiting = createTicket(h.store, key);
  const claimed = claim(h.store, ALICE, waiting);

  const { enablePrivacyScreen, ...missingKey } = NO_GRANTS;
  assert.ok(typeof enablePrivacyScreen === 'boolean');
  const invalidPermissions = [
    null,
    {},
    missingKey,
    { ...FULL_ACCESS, extra: false },
    { ...VIEW_ONLY, allowViewScreen: 'true' },
    {
      allowViewScreen: false,
      allowMouseKeyboard: true,
      allowFileClipboard: false,
      enablePrivacyScreen: false,
    },
  ];

  for (const permissions of invalidPermissions) {
    const before = customerTicket(h.store, { action: 'status', key });
    expectFailure(() => issue(h.store, key, permissions));
    const after = customerTicket(h.store, { action: 'status', key });
    assert.equal(after.version, before.version);
    assert.equal(after.code, null);
    assert.equal(after.codeExpiresAt, null);
    assert.deepEqual(after.permissions, NO_GRANTS);
  }

  const issued = issue(h.store, key, FULL_ACCESS);
  assertValidTicket(issued, { key });
  assert.equal(issued.state, 'assigned');
  assert.equal(issued.ownerId, ALICE.id);
  assert.deepEqual(issued.permissions, FULL_ACCESS);
  assert.equal(issued.codeExpiresAt, h.clock.now() + CODE_TTL);
  assertAdvanced(claimed, issued);

  const active = start(h.store, ALICE, issued);
  assert.equal(active.state, 'active');
});

test('only the owner starts, and handoff requires fresh consent from the new owner', (t) => {
  const h = createHarness(t);
  const key = randomUUID();
  const waiting = createTicket(h.store, key);
  const claimed = claim(h.store, ALICE, waiting);
  const issued = issue(h.store, key, VIEW_ONLY);

  expectFailure(() =>
    advisorTicket(h.store, BOB, {
      action: 'start',
      id: issued.id,
      version: issued.version,
    }),
  );
  expectFailure(() =>
    advisorTicket(h.store, BOB, {
      action: 'handoff',
      id: issued.id,
      version: issued.version,
      to: BOB.id,
    }),
  );

  const active = start(h.store, ALICE, issued);
  assert.equal(active.state, 'active');
  assert.equal(active.ownerId, ALICE.id);

  expectFailure(() =>
    advisorTicket(h.store, BOB, {
      action: 'handoff',
      id: active.id,
      version: active.version,
      to: BOB.id,
    }),
  );
  expectFailure(() =>
    advisorTicket(h.store, ALICE, {
      action: 'handoff',
      id: active.id,
      version: active.version,
      to: ALICE.id,
    }),
  );

  const handedOff = advisorTicket(h.store, ALICE, {
    action: 'handoff',
    id: active.id,
    version: active.version,
    to: BOB.id,
  });
  assertValidTicket(handedOff, { key });
  assert.equal(handedOff.state, 'assigned');
  assert.equal(handedOff.ownerId, BOB.id);
  assert.equal(handedOff.code, null);
  assert.equal(handedOff.codeExpiresAt, null);
  assert.deepEqual(handedOff.permissions, NO_GRANTS);
  assertAdvanced(active, handedOff);

  expectFailure(() =>
    advisorTicket(h.store, ALICE, {
      action: 'start',
      id: handedOff.id,
      version: handedOff.version,
    }),
  );
  expectFailure(() =>
    advisorTicket(h.store, BOB, {
      action: 'start',
      id: handedOff.id,
      version: handedOff.version,
    }),
  );

  const reissued = issue(h.store, key, VIEW_ONLY);
  assert.ok(reissued.code);
  assert.equal(reissued.codeExpiresAt, h.clock.now() + CODE_TTL);
  assertAdvanced(handedOff, reissued);

  const activeAgain = start(h.store, BOB, reissued);
  assert.equal(activeAgain.state, 'active');
  assert.equal(activeAgain.ownerId, BOB.id);

  expectFailure(() =>
    advisorTicket(h.store, ALICE, {
      action: 'close',
      id: activeAgain.id,
      version: activeAgain.version,
    }),
  );
  const closed = close(h.store, BOB, activeAgain);
  assert.equal(closed.state, 'closed');
  assertAdvanced(activeAgain, closed);
  expectFailure(() =>
    advisorTicket(h.store, BOB, {
      action: 'close',
      id: closed.id,
      version: closed.version,
    }),
  );
});

test('expired support codes require reissue, and view consent gates start', (t) => {
  const h = createHarness(t);
  const key = randomUUID();
  const waiting = createTicket(h.store, key);
  const claimed = claim(h.store, ALICE, waiting);

  const noView = issue(h.store, key, NO_GRANTS);
  assert.equal(noView.codeExpiresAt, h.clock.now() + CODE_TTL);
  assertAdvanced(claimed, noView);
  expectFailure(() =>
    advisorTicket(h.store, ALICE, {
      action: 'start',
      id: noView.id,
      version: noView.version,
    }),
  );

  h.clock.advance(CODE_TTL + 1);
  expectFailure(() =>
    advisorTicket(h.store, ALICE, {
      action: 'start',
      id: noView.id,
      version: noView.version,
    }),
  );

  const reissued = issue(h.store, key, VIEW_ONLY);
  assertValidTicket(reissued, { key });
  assert.equal(reissued.state, 'assigned');
  assert.equal(reissued.ownerId, ALICE.id);
  assert.deepEqual(reissued.permissions, VIEW_ONLY);
  assert.equal(reissued.codeExpiresAt, h.clock.now() + CODE_TTL);
  assertAdvanced(noView, reissued);

  const active = start(h.store, ALICE, reissued);
  assert.equal(active.state, 'active');
});

test('an invitation auto-assigns without issuing a support code', (t) => {
  const h = createHarness(t);
  const invitation = h.store.advisor(ALICE, { action: 'invite' });
  const key = randomUUID();
  const assigned = createTicket(h.store, key, {
    topic: 'apple',
    agentCode: invitation.agentCode,
  });
  assertValidTicket(assigned, { key });
  assert.equal(assigned.state, 'assigned');
  assert.equal(assigned.ownerId, ALICE.id);
  assert.equal(assigned.code, null);
  assert.equal(assigned.codeExpiresAt, null);
  assert.deepEqual(assigned.permissions, NO_GRANTS);
});

test('claim after customer issue preserves code and consent and never issues', (t) => {
  const h = createHarness(t);
  const key = randomUUID();
  const waiting = createTicket(h.store, key);
  const issuedBeforeClaim = issue(h.store, key, VIEW_ONLY);
  assert.equal(issuedBeforeClaim.state, 'waiting');
  assert.equal(issuedBeforeClaim.ownerId, null);
  assert.match(issuedBeforeClaim.code, /^\d{8}$/);
  assertAdvanced(waiting, issuedBeforeClaim);

  expectFailure(() => claim(h.store, ALICE, waiting));
  const claimed = claim(h.store, ALICE, issuedBeforeClaim);
  assertValidTicket(claimed, { key });
  assert.equal(claimed.state, 'assigned');
  assert.equal(claimed.ownerId, ALICE.id);
  assert.equal(claimed.code, issuedBeforeClaim.code, 'claim must preserve the issued code');
  assert.equal(claimed.codeExpiresAt, issuedBeforeClaim.codeExpiresAt);
  assert.deepEqual(claimed.permissions, VIEW_ONLY);
  assertAdvanced(issuedBeforeClaim, claimed);

  // Claiming a plain waiting ticket still issues nothing.
  const plainKey = randomUUID();
  const plainWaiting = createTicket(h.store, plainKey);
  const plainClaimed = claim(h.store, BOB, plainWaiting);
  assert.equal(plainClaimed.state, 'assigned');
  assert.equal(plainClaimed.ownerId, BOB.id);
  assert.equal(plainClaimed.code, null);
  assert.equal(plainClaimed.codeExpiresAt, null);
  assert.deepEqual(plainClaimed.permissions, NO_GRANTS);
  assertAdvanced(plainWaiting, plainClaimed);

  const active = start(h.store, ALICE, claimed);
  assert.equal(active.state, 'active');
});

test('every explicit issue rotates the code, even with unchanged consent', (t) => {
  const h = createHarness(t);
  const key = randomUUID();
  const waiting = createTicket(h.store, key);

  // Issue before claim with all-false permissions still rotates and versions.
  const preClaim = issue(h.store, key, NO_GRANTS);
  assertValidTicket(preClaim, { key });
  assert.equal(preClaim.state, 'waiting');
  assert.equal(preClaim.ownerId, null);
  assert.match(preClaim.code, /^\d{8}$/);
  assert.equal(preClaim.codeExpiresAt, h.clock.now() + CODE_TTL);
  assert.deepEqual(preClaim.permissions, NO_GRANTS);
  assertAdvanced(waiting, preClaim);

  // Same permissions again: new code, new expiry, version advances.
  h.clock.advance(MINUTE);
  const samePerms = issue(h.store, key, NO_GRANTS);
  assert.match(samePerms.code, /^\d{8}$/);
  assert.notEqual(samePerms.code, preClaim.code, 'issue must rotate the support code');
  assert.equal(samePerms.codeExpiresAt, h.clock.now() + CODE_TTL);
  assert.deepEqual(samePerms.permissions, NO_GRANTS);
  assertAdvanced(preClaim, samePerms);

  const claimed = claim(h.store, ALICE, samePerms);
  assert.equal(claimed.code, samePerms.code);
  assert.equal(claimed.codeExpiresAt, samePerms.codeExpiresAt);

  const issued = issue(h.store, key, VIEW_ONLY);
  assert.notEqual(issued.code, claimed.code);
  assert.equal(issued.codeExpiresAt, h.clock.now() + CODE_TTL);
  assertAdvanced(claimed, issued);

  const active = start(h.store, ALICE, issued);
  assert.equal(active.state, 'active');

  // Active ticket with identical permissions still rotates and returns to assigned.
  h.clock.advance(MINUTE);
  const activeReissue = issue(h.store, key, VIEW_ONLY);
  assertValidTicket(activeReissue, { key });
  assert.equal(activeReissue.state, 'assigned');
  assert.equal(activeReissue.ownerId, ALICE.id);
  assert.match(activeReissue.code, /^\d{8}$/);
  assert.notEqual(activeReissue.code, issued.code, 'active reissue must rotate the code');
  assert.equal(activeReissue.codeExpiresAt, h.clock.now() + CODE_TTL);
  assert.deepEqual(activeReissue.permissions, VIEW_ONLY);
  assertAdvanced(active, activeReissue);

  // Fresh start is required after the reissue.
  const restarted = start(h.store, ALICE, activeReissue);
  assert.equal(restarted.state, 'active');
  assertAdvanced(activeReissue, restarted);
});

test('configured members list is the exclusive source for handoff targets', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'rete-ticket-store-'));
  const filename = join(dir, 'tickets.sqlite');
  const fixedNow = START;
  let store = openTicketStore({
    filename,
    site: SITE,
    now: () => fixedNow,
    members: [ALICE, BOB],
  });
  t.after(() => {
    try {
      store.close();
    } catch {
      // Cleanup only.
    }
    rmSync(dir, { recursive: true, force: true });
  });

  // BOB is active and remembered in the persisted members table.
  const bobTicket = claim(store, BOB, createTicket(store, randomUUID()));
  assert.equal(bobTicket.ownerId, BOB.id);
  store.close();
  store = openTicketStore({
    filename,
    site: SITE,
    now: () => fixedNow,
    members: [ALICE],
  });

  const aliceTicket = claim(store, ALICE, createTicket(store, randomUUID()));
  const error = expectFailure(() =>
    advisorTicket(store, ALICE, {
      action: 'handoff',
      id: aliceTicket.id,
      version: aliceTicket.version,
      to: BOB.id,
    }),
  );
  assert.equal(error.status, 404, 'previously-seen staff are not valid handoff targets');
  assert.equal(aliceTicket.code, null);
});

test('ticket expiry and customer cancellation are terminal transitions', (t) => {
  const h = createHarness(t);
  const keyCancel = randomUUID();
  const waitingCancel = createTicket(h.store, keyCancel, { topic: 'grape' });
  const cancelled = customerTicket(h.store, { action: 'cancel', key: keyCancel });

  assertValidTicket(cancelled, { key: keyCancel });
  assert.equal(cancelled.state, 'cancelled');
  assertAdvanced(waitingCancel, cancelled);
  assert.deepEqual(cancelled.permissions, NO_GRANTS);

  const cancelledAgain = customerTicket(h.store, { action: 'status', key: keyCancel });
  assert.deepEqual(cancelledAgain, cancelled);
  expectFailure(() =>
    advisorTicket(h.store, ALICE, {
      action: 'claim',
      id: cancelled.id,
      version: cancelled.version,
    }),
  );
  expectFailure(() => issue(h.store, keyCancel, VIEW_ONLY));

  const keyExpire = randomUUID();
  const expiring = createTicket(h.store, keyExpire, { topic: 'pineapple' });
  h.clock.advance(expiring.expiresAt - h.clock.now() + 1);

  const expired = customerTicket(h.store, { action: 'status', key: keyExpire });
  assertValidTicket(expired, { key: keyExpire });
  assert.equal(expired.id, expiring.id);
  assert.equal(expired.state, 'expired');
  assert.equal(expired.expiresAt, expiring.expiresAt);

  expectFailure(() =>
    advisorTicket(h.store, ALICE, {
      action: 'claim',
      id: expired.id,
      version: expired.version,
    }),
  );
  expectFailure(() => issue(h.store, keyExpire, VIEW_ONLY));

  const stillExpired = customerTicket(h.store, { action: 'status', key: keyExpire });
  assert.equal(stillExpired.state, 'expired');
});

test('tickets, keys, invitations, approvals, and versions survive restart', (t) => {
  const h = createHarness(t);
  const key = randomUUID();
  const waiting = createTicket(h.store, key, { topic: 'peach' });
  const invitation = h.store.advisor(ALICE, { action: 'invite' });
  const claimed = claim(h.store, ALICE, waiting);
  const issued = issue(h.store, key, VIEW_ONLY);
  assert.ok(issued.code);
  assert.equal(issued.codeExpiresAt, h.clock.now() + CODE_TTL);

  h.reopen();

  const persisted = customerTicket(h.store, { action: 'status', key });
  assertValidTicket(persisted, { key });
  assert.deepEqual(persisted, issued);
  expectFailure(() => h.store.customer({ action: 'status', key: randomUUID() }));

  const invitedKey = randomUUID();
  const invited = createTicket(h.store, invitedKey, {
    topic: 'banana',
    agentCode: invitation.agentCode,
  });
  assert.equal(invited.state, 'assigned');
  assert.equal(invited.ownerId, ALICE.id);
  assertValidTicket(invited, { key: invitedKey });

  const active = advisorTicket(h.store, ALICE, {
    action: 'start',
    id: persisted.id,
    version: persisted.version,
  });
  assert.equal(active.state, 'active');
  assert.equal(active.ownerId, ALICE.id);
  assertAdvanced(issued, active);

  h.reopen();

  const activeAgain = customerTicket(h.store, { action: 'status', key });
  assert.equal(activeAgain.state, 'active');
  assert.equal(activeAgain.ownerId, ALICE.id);
  assert.equal(activeAgain.version, active.version);
  assert.deepEqual(activeAgain.permissions, VIEW_ONLY);

  const closed = advisorTicket(h.store, ALICE, {
    action: 'close',
    id: activeAgain.id,
    version: activeAgain.version,
  });
  assert.equal(closed.state, 'closed');
  assertAdvanced(activeAgain, closed);

  const closedAgain = customerTicket(h.store, { action: 'status', key });
  assert.equal(closedAgain.state, 'closed');
  assert.equal(closedAgain.version, closed.version);
});
