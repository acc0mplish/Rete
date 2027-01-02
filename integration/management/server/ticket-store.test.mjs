import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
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
const UUID_V4_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

function createHarness(t, options = {}) {
  let current = START;
  const clock = {
    now: () => current,
    advance(ms) {
      current += ms;
    },
  };
  const dir = mkdtempSync(join(tmpdir(), 'rete-ticket-store-'));
  const filename = join(dir, 'tickets.sqlite');
  const storeOptions = {
    filename,
    site: SITE,
    now: clock.now,
    members: options.members === undefined ? [ALICE, BOB] : options.members,
    requireConsentVersion: options.requireConsentVersion === true,
  };
  if (options.isStaffEligible !== undefined) {
    storeOptions.isStaffEligible = options.isStaffEligible;
  }
  if (options.workflowOnly !== undefined) {
    storeOptions.workflowOnly = options.workflowOnly;
  }
  let store = openTicketStore(storeOptions);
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
    reopen(overrides = {}) {
      store.close();
      store = openTicketStore({ ...storeOptions, ...overrides });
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

function issueStrict(store, key, ticket, permissions) {
  return customerTicket(store, {
    action: 'issue',
    key,
    permissions,
    version: ticket.version,
    ownerId: ticket.ownerId,
  });
}

function revoke(store, key, ticket) {
  return customerTicket(store, {
    action: 'revoke',
    key,
    version: ticket.version,
    ownerId: ticket.ownerId,
  });
}

function hostIntent(store, ticket) {
  const intent = store.hostIntent(ticket.id);
  assert.ok(intent, 'expected a pending trusted host intent');
  return intent;
}

function hostReceipt(store, ticket, outcome, overrides = {}) {
  const intent = hostIntent(store, ticket);
  return {
    id: ticket.id,
    version: intent.version,
    ownerId: intent.ownerId,
    sessionId: intent.sessionId,
    outcome,
    permissions: intent.permissions,
    ...overrides,
  };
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
  assert.ok(
    ['none', 'starting', 'connected', 'stopping', 'stopped', 'failed'].includes(ticket.hostState),
    `unexpected hostState: ${String(ticket.hostState)}`,
  );
  assert.ok(ticket.hostUpdatedAt === null || Number.isInteger(ticket.hostUpdatedAt));
  assert.ok(
    ['none', 'granted', 'expired', 'revoked'].includes(ticket.consentState),
    `unexpected consentState: ${String(ticket.consentState)}`,
  );
  return ticket;
}

function assertAdvanced(before, after) {
  assert.ok(after.version > before.version, 'mutations must advance the ticket version');
}

function containsIdentifier(value, needle, { skipUuids = false } = {}) {
  if (typeof value === 'string') {
    return !(skipUuids && UUID_RE.test(value) && value !== needle) && value.includes(needle);
  }
  if (Array.isArray(value)) {
    return value.some((entry) => containsIdentifier(entry, needle, { skipUuids }));
  }
  if (value && typeof value === 'object') {
    return Object.entries(value).some(
      ([key, entry]) => key.includes(needle)
        || containsIdentifier(entry, needle, { skipUuids }),
    );
  }
  return false;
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

  assert.equal(handedOff.hostState, 'stopping');
  const aliceIntent = hostIntent(h.store, handedOff);
  assert.equal(aliceIntent.action, 'stop');
  assert.equal(aliceIntent.ownerId, ALICE.id);
  assert.equal(aliceIntent.version, active.version);
  assert.deepEqual(aliceIntent.permissions, VIEW_ONLY);

  const reissued = issue(h.store, key, VIEW_ONLY);
  assert.ok(reissued.code);
  assert.equal(reissued.codeExpiresAt, h.clock.now() + CODE_TTL);
  assertAdvanced(handedOff, reissued);
  assert.equal(reissued.hostState, 'stopping');

  // The original session must be proven stopped before Bob may start.
  expectFailure(() => start(h.store, BOB, reissued));
  expectFailure(() =>
    h.store.confirmHost(hostReceipt(h.store, handedOff, 'connected')),
  );
  expectFailure(() =>
    h.store.confirmHost(
      hostReceipt(h.store, handedOff, 'stopped', { sessionId: 'wrong-session' }),
    ),
  );
  const stoppedAlice = h.store.confirmHost(hostReceipt(h.store, handedOff, 'stopped'));
  assert.equal(stoppedAlice.hostState, 'stopped');
  assert.equal(stoppedAlice.ownerId, BOB.id);
  assert.equal(h.store.hostIntent(reissued.id), null);

  const activeAgain = start(h.store, BOB, reissued);
  assert.equal(activeAgain.state, 'active');
  assert.equal(activeAgain.ownerId, BOB.id);
  const bobIntent = hostIntent(h.store, activeAgain);
  assert.notEqual(bobIntent.sessionId, aliceIntent.sessionId);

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

test('non-owner staff projections hide consent, permissions, PII, code, and timestamps', (t) => {
  const h = createHarness(t, { requireConsentVersion: true });
  const listed = (actor, ticketId) => {
    const item = h.store
      .advisor(actor, { action: 'list' })
      .items.find((entry) => entry.id === ticketId);
    assert.ok(item, 'ticket must be visible in the staff queue');
    return item;
  };
  const assertRedacted = (view) => {
    assert.equal(view.consentState, 'none');
    assert.deepEqual(view.permissions, NO_GRANTS);
    assert.equal(view.name, '');
    assert.equal(view.note, '');
    assert.equal(view.code, null);
    assert.equal(view.codeExpiresAt, null);
    assert.equal(view.hostUpdatedAt, null);
  };

  const key = randomUUID();
  const name = 'Private Customer Name';
  const note = 'private-note-value';
  const claimed = claim(h.store, ALICE, createTicket(h.store, key, { name, note }));
  const issued = issueStrict(h.store, key, claimed, VIEW_ONLY);
  const active = start(h.store, ALICE, issued);
  const connected = h.store.confirmHost(hostReceipt(h.store, active, 'connected'));
  const handed = advisorTicket(h.store, ALICE, {
    action: 'handoff',
    id: connected.id,
    version: connected.version,
    to: BOB.id,
  });

  // The new owner receives genuine fresh consent bound to their own version.
  const reissued = issueStrict(h.store, key, handed, VIEW_ONLY);
  assert.equal(reissued.ownerId, BOB.id);
  assert.equal(reissued.consentState, 'granted');
  assert.equal(reissued.hostState, 'stopping');

  const bobView = listed(BOB, reissued.id);
  assert.equal(bobView.consentState, 'granted');
  assert.deepEqual(bobView.permissions, VIEW_ONLY);
  assert.equal(bobView.name, name);
  assert.equal(bobView.note, note);
  assert.equal(bobView.code, reissued.code);
  assert.equal(bobView.codeExpiresAt, reissued.codeExpiresAt);
  assert.ok(Number.isInteger(bobView.hostUpdatedAt));

  // The previous adviser is no longer the live owner and sees only queue data.
  const aliceView = listed(ALICE, reissued.id);
  assert.equal(aliceView.ownerId, BOB.id);
  assert.equal(aliceView.version, reissued.version);
  assert.equal(aliceView.state, 'assigned');
  assert.equal(aliceView.hostState, 'stopping');
  assertRedacted(aliceView);
  // Action results use the same non-owner projection as the list.
  assertRedacted(handed);

  // The explicit public customer response is unchanged by staff redaction.
  const publicView = customerTicket(h.store, { action: 'status', key });
  assertValidTicket(publicView, { key });
  assert.equal(publicView.consentState, 'granted');
  assert.deepEqual(publicView.permissions, VIEW_ONLY);
  assert.equal(publicView.code, reissued.code);
  assert.equal(publicView.codeExpiresAt, reissued.codeExpiresAt);
  assert.ok(Number.isInteger(publicView.createdAt));

  // Host lifecycle evidence still belongs to the original session until it stops.
  const stopIntent = hostIntent(h.store, connected);
  assert.equal(stopIntent.action, 'stop');
  assert.deepEqual(stopIntent.permissions, VIEW_ONLY);
  const stopped = h.store.confirmHost(hostReceipt(h.store, connected, 'stopped'));
  assert.equal(stopped.hostState, 'stopped');
  const bobActive = start(h.store, BOB, stopped);
  assert.equal(bobActive.state, 'active');
  assert.equal(bobActive.ownerId, BOB.id);
  assert.equal(bobActive.hostState, 'starting');
  const bobActiveView = listed(BOB, bobActive.id);
  assert.equal(bobActiveView.consentState, 'granted');
  assert.deepEqual(bobActiveView.permissions, VIEW_ONLY);
  assertRedacted(listed(ALICE, bobActive.id));

  // Revocation stays visible to the live owner and hidden from non-owners.
  const revokeKey = randomUUID();
  const revokeName = 'Another Customer';
  const revokeNote = 'revocation-note';
  const revokeClaimed = claim(
    h.store,
    ALICE,
    createTicket(h.store, revokeKey, { name: revokeName, note: revokeNote }),
  );
  const revokeIssued = issueStrict(h.store, revokeKey, revokeClaimed, VIEW_ONLY);
  const revoked = revoke(h.store, revokeKey, revokeIssued);
  assert.equal(revoked.consentState, 'revoked');
  const aliceRevoked = listed(ALICE, revoked.id);
  assert.equal(aliceRevoked.consentState, 'revoked');
  assert.deepEqual(aliceRevoked.permissions, NO_GRANTS);
  assert.equal(aliceRevoked.name, revokeName);
  assert.equal(aliceRevoked.note, revokeNote);
  assertRedacted(listed(BOB, revoked.id));

  // An unowned queue ticket is never projected as owned to any adviser.
  const queueKey = randomUUID();
  const queueWaiting = createTicket(h.store, queueKey, {
    name: 'Queue Customer',
    note: 'queue-note',
  });
  const queued = issueStrict(h.store, queueKey, queueWaiting, VIEW_ONLY);
  assert.equal(queued.state, 'waiting');
  assert.equal(queued.ownerId, null);
  assert.equal(queued.consentState, 'granted');
  for (const actor of [ALICE, BOB]) {
    const view = listed(actor, queued.id);
    assert.equal(view.ownerId, null);
    assert.equal(view.state, 'waiting');
    assertRedacted(view);
  }
  const queuePublic = customerTicket(h.store, { action: 'status', key: queueKey });
  assertValidTicket(queuePublic, { key: queueKey });
  assert.equal(queuePublic.consentState, 'granted');
  assert.deepEqual(queuePublic.permissions, VIEW_ONLY);
  assert.equal(queuePublic.code, queued.code);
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
  assert.equal(active.hostState, 'starting');
  const firstIntent = hostIntent(h.store, active);
  assert.equal(firstIntent.action, 'start');

  // Active ticket with identical permissions still rotates and returns to assigned.
  h.clock.advance(MINUTE);
  const activeReissue = issue(h.store, key, VIEW_ONLY);
  assertValidTicket(activeReissue, { key });
  assert.equal(activeReissue.state, 'assigned');
  assert.equal(activeReissue.ownerId, ALICE.id);
  assert.equal(activeReissue.hostState, 'stopping');
  assert.match(activeReissue.code, /^\d{8}$/);
  assert.notEqual(activeReissue.code, issued.code, 'active reissue must rotate the code');
  assert.equal(activeReissue.codeExpiresAt, h.clock.now() + CODE_TTL);
  assert.deepEqual(activeReissue.permissions, VIEW_ONLY);
  assertAdvanced(active, activeReissue);

  // The previous start evidence and session survive the reissue.
  const stopIntent = hostIntent(h.store, activeReissue);
  assert.equal(stopIntent.action, 'stop');
  assert.equal(stopIntent.sessionId, firstIntent.sessionId);
  assert.equal(stopIntent.version, active.version);
  assert.equal(stopIntent.ownerId, ALICE.id);
  assert.deepEqual(stopIntent.permissions, VIEW_ONLY);

  // Fresh start is required after the reissue, and not before an exact stop.
  expectFailure(() => start(h.store, ALICE, activeReissue));
  expectFailure(() => h.store.confirmHost(hostReceipt(h.store, active, 'connected')));
  expectFailure(() =>
    h.store.confirmHost(
      hostReceipt(h.store, active, 'stopped', { permissions: FULL_ACCESS }),
    ),
  );
  const stopped = h.store.confirmHost(hostReceipt(h.store, active, 'stopped'));
  assert.equal(stopped.hostState, 'stopped');

  const restarted = start(h.store, ALICE, activeReissue);
  assert.equal(restarted.state, 'active');
  assertAdvanced(activeReissue, restarted);
  const secondIntent = hostIntent(h.store, restarted);
  assert.equal(secondIntent.action, 'start');
  assert.notEqual(secondIntent.sessionId, firstIntent.sessionId);
  expectFailure(() =>
    h.store.confirmHost(
      hostReceipt(h.store, active, 'connected', {
        version: firstIntent.version,
        sessionId: firstIntent.sessionId,
      }),
    ),
  );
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

test('strict consent bodies require the exact displayed version and owner', (t) => {
  const strict = createHarness(t, { requireConsentVersion: true });
  const key = randomUUID();
  const waiting = createTicket(strict.store, key);
  const claimed = claim(strict.store, ALICE, waiting);

  expectFailure(() =>
    customerTicket(strict.store, { action: 'issue', key, permissions: VIEW_ONLY }),
  );
  expectFailure(() =>
    customerTicket(strict.store, {
      action: 'issue',
      key,
      permissions: VIEW_ONLY,
      version: claimed.version,
    }),
  );
  expectFailure(() =>
    customerTicket(strict.store, {
      action: 'issue',
      key,
      permissions: VIEW_ONLY,
      ownerId: claimed.ownerId,
    }),
  );
  expectFailure(() => issueStrict(strict.store, key, { ...claimed, version: claimed.version - 1 }, VIEW_ONLY));
  expectFailure(() => issueStrict(strict.store, key, { ...claimed, ownerId: BOB.id }, VIEW_ONLY));

  const issued = issueStrict(strict.store, key, claimed, VIEW_ONLY);
  assertValidTicket(issued, { key });
  assert.equal(issued.consentState, 'granted');
  assert.equal(issued.hostState, 'none');
  assert.equal(issued.hostUpdatedAt, null);
  assertAdvanced(claimed, issued);

  const legacy = createHarness(t);
  const legacyKey = randomUUID();
  const legacyClaimed = claim(legacy.store, ALICE, createTicket(legacy.store, legacyKey));
  expectFailure(() =>
    customerTicket(legacy.store, {
      action: 'issue',
      key: legacyKey,
      permissions: VIEW_ONLY,
      version: legacyClaimed.version,
    }),
  );
  expectFailure(() =>
    customerTicket(legacy.store, {
      action: 'issue',
      key: legacyKey,
      permissions: VIEW_ONLY,
      version: legacyClaimed.version,
      ownerId: BOB.id,
    }),
  );
  assert.equal(issue(legacy.store, legacyKey, VIEW_ONLY).state, 'assigned');
});

test('revoke withdraws consent independently and waits for trusted host stop', (t) => {
  const h = createHarness(t, { requireConsentVersion: true });
  const key = randomUUID();
  const claimed = claim(h.store, ALICE, createTicket(h.store, key));
  const issued = issueStrict(h.store, key, claimed, VIEW_ONLY);
  const active = start(h.store, ALICE, issued);
  assert.equal(active.hostState, 'starting');
  const startIntent = hostIntent(h.store, active);
  assert.equal(startIntent.action, 'start');
  expectFailure(() =>
    h.store.confirmHost(
      hostReceipt(h.store, active, 'connected', { sessionId: 'wrong-session' }),
    ),
  );
  const connected = h.store.confirmHost(hostReceipt(h.store, active, 'connected'));
  assertValidTicket(connected, { key });
  assert.equal(connected.hostState, 'connected');
  assert.equal(connected.hostUpdatedAt, h.clock.now());
  assert.equal(connected.version, active.version);

  expectFailure(() =>
    customerTicket(h.store, { action: 'revoke', key, version: connected.version }),
  );
  const revoked = revoke(h.store, key, connected);
  assertValidTicket(revoked, { key });
  assert.equal(revoked.state, 'assigned');
  assert.equal(revoked.consentState, 'revoked');
  assert.equal(revoked.hostState, 'stopping');
  assert.equal(revoked.code, null);
  assert.equal(revoked.codeExpiresAt, null);
  assert.deepEqual(revoked.permissions, NO_GRANTS);
  assertAdvanced(connected, revoked);

  const reissued = issueStrict(h.store, key, revoked, VIEW_ONLY);
  assert.equal(reissued.consentState, 'granted');
  assert.equal(reissued.hostState, 'stopping');
  expectFailure(() => start(h.store, ALICE, reissued));
  expectFailure(() =>
    h.store.confirmHost(hostReceipt(h.store, active, 'connected')),
  );
  expectFailure(() =>
    h.store.confirmHost(
      hostReceipt(h.store, active, 'stopped', { sessionId: 'wrong-session' }),
    ),
  );
  const stopReceipt = hostReceipt(h.store, active, 'stopped');
  const stopped = h.store.confirmHost(stopReceipt);
  assertValidTicket(stopped, { key });
  assert.equal(stopped.hostState, 'stopped');
  assert.equal(stopped.consentState, 'granted');
  expectFailure(() => h.store.confirmHost(stopReceipt));

  const restarted = start(h.store, ALICE, reissued);
  assert.equal(restarted.state, 'active');
  assert.equal(restarted.hostState, 'starting');
  const restartedIntent = hostIntent(h.store, restarted);
  assert.notEqual(restartedIntent.sessionId, startIntent.sessionId);

  const legacy = createHarness(t);
  const legacyKey = randomUUID();
  const legacyClaimed = claim(legacy.store, ALICE, createTicket(legacy.store, legacyKey));
  const legacyIssued = issue(legacy.store, legacyKey, VIEW_ONLY);
  expectFailure(() =>
    customerTicket(legacy.store, {
      action: 'revoke',
      key: legacyKey,
      version: legacyIssued.version,
    }),
  );
  assert.equal(revoke(legacy.store, legacyKey, legacyIssued).consentState, 'revoked');
});

test('handoff clears consent, rejects stale issue, and accepts stop for the original session', (t) => {
  const h = createHarness(t, { requireConsentVersion: true });
  const key = randomUUID();
  const claimed = claim(h.store, ALICE, createTicket(h.store, key));
  const issued = issueStrict(h.store, key, claimed, VIEW_ONLY);
  const active = start(h.store, ALICE, issued);
  const startIntent = hostIntent(h.store, active);
  const connected = h.store.confirmHost(hostReceipt(h.store, active, 'connected'));

  const handed = advisorTicket(h.store, ALICE, {
    action: 'handoff',
    id: connected.id,
    version: connected.version,
    to: BOB.id,
  });
  assertValidTicket(handed, { key });
  assert.equal(handed.state, 'assigned');
  assert.equal(handed.ownerId, BOB.id);
  assert.equal(handed.code, null);
  assert.deepEqual(handed.permissions, NO_GRANTS);
  assert.equal(handed.consentState, 'none');
  assert.equal(handed.hostState, 'stopping');
  assertAdvanced(connected, handed);
  const handoffIntent = hostIntent(h.store, handed);
  assert.equal(handoffIntent.action, 'stop');
  assert.equal(handoffIntent.sessionId, startIntent.sessionId);
  assert.equal(handoffIntent.ownerId, ALICE.id);
  assert.equal(handoffIntent.version, active.version);

  expectFailure(() => issueStrict(h.store, key, connected, VIEW_ONLY));
  const reissued = issueStrict(h.store, key, handed, VIEW_ONLY);
  assert.equal(reissued.consentState, 'granted');
  assert.equal(reissued.ownerId, BOB.id);
  assert.equal(reissued.hostState, 'stopping');

  expectFailure(() =>
    h.store.confirmHost(hostReceipt(h.store, handed, 'connected')),
  );
  expectFailure(() => start(h.store, BOB, reissued));
  expectFailure(() =>
    h.store.confirmHost(
      hostReceipt(h.store, handed, 'stopped', { sessionId: 'wrong-session' }),
    ),
  );
  expectFailure(() =>
    h.store.confirmHost(
      hostReceipt(h.store, handed, 'stopped', { ownerId: BOB.id }),
    ),
  );

  const stopReceipt = hostReceipt(h.store, handed, 'stopped');
  const stopped = h.store.confirmHost(stopReceipt);
  assertValidTicket(stopped, { key });
  assert.equal(stopped.hostState, 'stopped');
  assert.equal(stopped.ownerId, BOB.id);
  expectFailure(() => h.store.confirmHost(stopReceipt));

  const activeAgain = start(h.store, BOB, reissued);
  assert.equal(activeAgain.state, 'active');
  assert.equal(activeAgain.ownerId, BOB.id);
  assert.equal(activeAgain.hostState, 'starting');
  assert.notEqual(hostIntent(h.store, activeAgain).sessionId, startIntent.sessionId);
});

test('host receipts enforce expiry, ordering, failures, and terminal records', (t) => {
  const h = createHarness(t, { requireConsentVersion: true });
  const key = randomUUID();
  const claimed = claim(h.store, ALICE, createTicket(h.store, key));
  const issued = issueStrict(h.store, key, claimed, VIEW_ONLY);
  const started = start(h.store, ALICE, issued);
  const startedIntent = hostIntent(h.store, started);
  assert.equal(startedIntent.action, 'start');

  h.clock.advance(CODE_TTL);
  const expiredConsent = customerTicket(h.store, { action: 'status', key });
  assert.equal(expiredConsent.consentState, 'expired');
  assert.equal(expiredConsent.state, 'assigned');
  assert.equal(expiredConsent.hostState, 'stopping');
  assert.equal(expiredConsent.code, null);
  assert.equal(expiredConsent.codeExpiresAt, null);
  assert.deepEqual(expiredConsent.permissions, NO_GRANTS);
  assertAdvanced(started, expiredConsent);
  const expiredIntent = hostIntent(h.store, started);
  assert.equal(expiredIntent.action, 'stop');
  assert.equal(expiredIntent.sessionId, startedIntent.sessionId);
  assert.equal(expiredIntent.version, started.version);
  expectFailure(() =>
    h.store.confirmHost(hostReceipt(h.store, started, 'connected')),
  );

  const reissued = issueStrict(h.store, key, expiredConsent, VIEW_ONLY);
  expectFailure(() => start(h.store, ALICE, reissued));
  expectFailure(() =>
    h.store.confirmHost(
      hostReceipt(h.store, started, 'stopped', { sessionId: 'wrong-session' }),
    ),
  );
  const expiredStopReceipt = hostReceipt(h.store, started, 'stopped');
  const stoppedOld = h.store.confirmHost(expiredStopReceipt);
  assert.equal(stoppedOld.hostState, 'stopped');
  expectFailure(() => h.store.confirmHost(expiredStopReceipt));

  const restarted = start(h.store, ALICE, reissued);
  const restartedIntent = hostIntent(h.store, restarted);
  assert.equal(restartedIntent.action, 'start');
  assert.notEqual(restartedIntent.sessionId, startedIntent.sessionId);
  expectFailure(() =>
    h.store.confirmHost(
      hostReceipt(h.store, restarted, 'connected', {
        sessionId: startedIntent.sessionId,
      }),
    ),
  );
  const connectedReceipt = hostReceipt(h.store, restarted, 'connected');
  const connected = h.store.confirmHost(connectedReceipt);
  assert.equal(connected.hostState, 'connected');
  expectFailure(() => h.store.confirmHost(connectedReceipt));
  // Healthy connected sessions have no pending hostIntent; receipts still
  // carry the exact original start binding.
  assert.equal(h.store.hostIntent(restarted.id), null);
  const failedWhileConnected = {
    id: restarted.id,
    version: restartedIntent.version,
    ownerId: restartedIntent.ownerId,
    sessionId: restartedIntent.sessionId,
    outcome: 'failed',
    permissions: restartedIntent.permissions,
  };
  expectFailure(() => h.store.confirmHost(failedWhileConnected));
  const stopReceipt = { ...failedWhileConnected, outcome: 'stopped' };
  const stopped = h.store.confirmHost(stopReceipt);
  assert.equal(stopped.hostState, 'stopped');
  expectFailure(() => h.store.confirmHost(stopReceipt));

  const key2 = randomUUID();
  const claimed2 = claim(h.store, ALICE, createTicket(h.store, key2));
  const issued2 = issueStrict(h.store, key2, claimed2, VIEW_ONLY);
  const active2 = start(h.store, ALICE, issued2);
  const failedReceipt = hostReceipt(h.store, active2, 'failed');
  const failed = h.store.confirmHost(failedReceipt);
  assert.equal(failed.hostState, 'failed');
  expectFailure(() => h.store.confirmHost(failedReceipt));
  expectFailure(() =>
    h.store.confirmHost(hostReceipt(h.store, active2, 'connected')),
  );
  expectFailure(() => start(h.store, ALICE, failed));
  const failedStopReceipt = hostReceipt(h.store, active2, 'stopped');
  const stoppedAfterFail = h.store.confirmHost(failedStopReceipt);
  assert.equal(stoppedAfterFail.hostState, 'stopped');
  assert.equal(stoppedAfterFail.state, 'assigned');
  expectFailure(() => h.store.confirmHost(failedStopReceipt));

  const closed = close(h.store, ALICE, stoppedAfterFail);
  assert.equal(closed.state, 'closed');
  assert.equal(closed.consentState, 'expired');
  assert.deepEqual(closed.permissions, NO_GRANTS);
  expectFailure(() =>
    h.store.confirmHost({ ...failedReceipt, outcome: 'connected' }),
  );

  const key3 = randomUUID();
  const claimed3 = claim(h.store, ALICE, createTicket(h.store, key3));
  const issued3 = issueStrict(h.store, key3, claimed3, VIEW_ONLY);
  const active3 = start(h.store, ALICE, issued3);
  const active3Intent = hostIntent(h.store, active3);
  h.clock.advance(DAY + 1);
  const expiredTicket = customerTicket(h.store, { action: 'status', key: key3 });
  assert.equal(expiredTicket.state, 'expired');
  assert.equal(expiredTicket.hostState, 'stopping');
  expectFailure(() =>
    h.store.confirmHost(hostReceipt(h.store, active3, 'connected')),
  );
  const expiredStop = hostReceipt(h.store, active3, 'stopped');
  assert.equal(expiredStop.sessionId, active3Intent.sessionId);
  const stoppedTerminal = h.store.confirmHost(expiredStop);
  assert.equal(stoppedTerminal.hostState, 'stopped');
  assert.equal(stoppedTerminal.state, 'expired');
  expectFailure(() => h.store.confirmHost(expiredStop));
});

test('hostIntent exposes the bound session read-only and never leaks it on ticket results', (t) => {
  const h = createHarness(t, { requireConsentVersion: true });
  const key = randomUUID();
  const claimed = claim(h.store, ALICE, createTicket(h.store, key));
  assert.equal(h.store.hostIntent(claimed.id), null);
  assert.equal(h.store.hostIntent(randomUUID()), null);

  const issued = issueStrict(h.store, key, claimed, FULL_ACCESS);
  assert.equal(h.store.hostIntent(issued.id), null, 'consent alone is not a host session');

  const active = start(h.store, ALICE, issued);
  const startIntent = hostIntent(h.store, active);
  assert.deepEqual(
    Object.keys(startIntent).sort(),
    ['action', 'deadline', 'id', 'ownerId', 'permissions', 'sessionId', 'version'].sort(),
  );
  assert.equal(startIntent.id, active.id);
  assert.equal(startIntent.action, 'start');
  assert.equal(startIntent.version, active.version);
  assert.equal(startIntent.ownerId, ALICE.id);
  assert.equal(startIntent.deadline, issued.codeExpiresAt);
  assert.deepEqual(startIntent.permissions, FULL_ACCESS);
  assert.match(startIntent.sessionId, UUID_RE);

  // Read-only: repeated reads return equal evidence and do not advance state.
  assert.deepEqual(hostIntent(h.store, active), startIntent);
  assert.deepEqual(hostIntent(h.store, active), startIntent);
  assert.equal(h.store.hostIntent('bad id?'), null);

  const customerView = customerTicket(h.store, { action: 'status', key });
  const staffView = h.store.advisor(ALICE, { action: 'list' }).items.find(
    (item) => item.id === active.id,
  );
  for (const view of [customerView, advisorTicket(h.store, ALICE, {
    action: 'handoff',
    id: active.id,
    version: active.version,
    to: BOB.id,
  })]) {
    assert.ok(view);
    const serialized = JSON.stringify(view);
    assert.ok(!serialized.includes(startIntent.sessionId));
    for (const hidden of ['sessionId', 'startVersion', 'startOwnerId', 'startDeadline', 'startPermissions']) {
      assert.ok(!(hidden in view), `ticket result leaked ${hidden}`);
    }
  }
  assert.ok(staffView);
  assert.ok(!JSON.stringify(staffView).includes(startIntent.sessionId));

  const stoppingIntent = hostIntent(h.store, active);
  assert.equal(stoppingIntent.action, 'stop');
  assert.equal(stoppingIntent.sessionId, startIntent.sessionId);
  assert.equal(stoppingIntent.version, startIntent.version);
  assert.deepEqual(stoppingIntent.permissions, FULL_ACCESS);
  const stopReceipt = hostReceipt(h.store, active, 'stopped');
  const stopped = h.store.confirmHost(stopReceipt);
  assert.equal(stopped.hostState, 'stopped');
  assert.equal(h.store.hostIntent(active.id), null);
  expectFailure(() => h.store.hostIntent(123));
});

test('all confirmHost receipts must match the bound session, including stopping while starting', (t) => {
  const h = createHarness(t, { requireConsentVersion: true });
  const key = randomUUID();
  const claimed = claim(h.store, ALICE, createTicket(h.store, key));
  const issued = issueStrict(h.store, key, claimed, VIEW_ONLY);
  const active = start(h.store, ALICE, issued);
  const intent = hostIntent(h.store, active);

  for (const overrides of [
    { sessionId: randomUUID() },
    { version: issued.version },
    { ownerId: BOB.id },
    { permissions: FULL_ACCESS },
  ]) {
    expectFailure(() =>
      h.store.confirmHost(hostReceipt(h.store, active, 'connected', overrides)),
    );
    const stillStarting = customerTicket(h.store, { action: 'status', key });
    assert.equal(stillStarting.hostState, 'starting');
    assert.equal(stillStarting.version, active.version);
  }
  expectFailure(() => start(h.store, ALICE, active));
  const stopReceipt = hostReceipt(h.store, active, 'stopped');
  for (const overrides of [
    { sessionId: randomUUID() },
    { version: issued.version },
    { ownerId: BOB.id },
    { permissions: FULL_ACCESS },
  ]) {
    expectFailure(() =>
      h.store.confirmHost(hostReceipt(h.store, active, 'stopped', overrides)),
    );
    const stillStarting = customerTicket(h.store, { action: 'status', key });
    assert.equal(stillStarting.hostState, 'starting');
  }

  const stopped = h.store.confirmHost(stopReceipt);
  assertValidTicket(stopped, { key });
  assert.equal(stopped.hostState, 'stopped');
  assert.equal(stopped.state, 'assigned');
  assert.equal(stopped.version, active.version);
  assert.equal(stopReceipt.sessionId, intent.sessionId);
  expectFailure(() => h.store.confirmHost(stopReceipt));
  expectFailure(() =>
    h.store.confirmHost({ ...stopReceipt, outcome: 'connected' }),
  );

  // Once proven stopped, a fresh start is possible with reissued consent.
  expectFailure(() => start(h.store, ALICE, stopped));
  const reissued = issueStrict(h.store, key, stopped, VIEW_ONLY);
  const restarted = start(h.store, ALICE, reissued);
  assert.equal(restarted.hostState, 'starting');
  const nextIntent = hostIntent(h.store, restarted);
  assert.equal(nextIntent.action, 'start');
  assert.notEqual(nextIntent.sessionId, intent.sessionId);
});

test('handoff while starting preserves the original session until an exact stop', (t) => {
  const h = createHarness(t, { requireConsentVersion: true });
  const key = randomUUID();
  const claimed = claim(h.store, ALICE, createTicket(h.store, key));
  const issued = issueStrict(h.store, key, claimed, VIEW_ONLY);
  const active = start(h.store, ALICE, issued);
  const intent = hostIntent(h.store, active);

  const handed = advisorTicket(h.store, ALICE, {
    action: 'handoff',
    id: active.id,
    version: active.version,
    to: BOB.id,
  });
  assert.equal(handed.hostState, 'stopping');
  assert.equal(handed.ownerId, BOB.id);
  assert.equal(handed.consentState, 'none');
  const handoffIntent = hostIntent(h.store, handed);
  assert.equal(handoffIntent.action, 'stop');
  assert.equal(handoffIntent.sessionId, intent.sessionId);
  assert.equal(handoffIntent.ownerId, ALICE.id);
  assert.equal(handoffIntent.version, active.version);
  assert.deepEqual(handoffIntent.permissions, VIEW_ONLY);

  expectFailure(() => start(h.store, BOB, handed));
  const reissued = issueStrict(h.store, key, handed, VIEW_ONLY);
  assert.equal(reissued.ownerId, BOB.id);
  assert.equal(reissued.hostState, 'stopping');
  expectFailure(() => start(h.store, BOB, reissued));
  expectFailure(() =>
    h.store.confirmHost(hostReceipt(h.store, handed, 'connected')),
  );
  expectFailure(() =>
    h.store.confirmHost(
      hostReceipt(h.store, handed, 'stopped', { sessionId: intent.sessionId, version: reissued.version }),
    ),
  );
  expectFailure(() =>
    h.store.confirmHost(
      hostReceipt(h.store, handed, 'stopped', { ownerId: BOB.id }),
    ),
  );
  const stopReceipt = hostReceipt(h.store, handed, 'stopped');
  assert.equal(stopReceipt.ownerId, ALICE.id);
  assert.equal(stopReceipt.version, active.version);
  const stopped = h.store.confirmHost(stopReceipt);
  assert.equal(stopped.hostState, 'stopped');
  expectFailure(() => h.store.confirmHost(stopReceipt));

  const bobActive = start(h.store, BOB, reissued);
  assert.equal(bobActive.ownerId, BOB.id);
  assert.equal(bobActive.hostState, 'starting');
  const bobIntent = hostIntent(h.store, bobActive);
  assert.equal(bobIntent.action, 'start');
  assert.equal(bobIntent.ownerId, BOB.id);
  assert.notEqual(bobIntent.sessionId, intent.sessionId);
  // The previous owner's session cannot connect to the new start.
  expectFailure(() =>
    h.store.confirmHost(hostReceipt(h.store, bobActive, 'connected', {
      sessionId: intent.sessionId,
    })),
  );
  const bobConnectedReceipt = hostReceipt(h.store, bobActive, 'connected');
  const connected = h.store.confirmHost(bobConnectedReceipt);
  assert.equal(connected.hostState, 'connected');
  expectFailure(() => h.store.confirmHost(bobConnectedReceipt));
});

test('reissue during start requires the original stop and rejects stale or wrong starts', (t) => {
  const h = createHarness(t, { requireConsentVersion: true });
  const key = randomUUID();
  const claimed = claim(h.store, ALICE, createTicket(h.store, key));
  const issued = issueStrict(h.store, key, claimed, VIEW_ONLY);
  const active = start(h.store, ALICE, issued);
  const intent = hostIntent(h.store, active);
  assert.equal(intent.action, 'start');

  h.clock.advance(MINUTE);
  const reissued = issueStrict(h.store, key, active, FULL_ACCESS);
  assert.equal(reissued.state, 'assigned');
  assert.equal(reissued.hostState, 'stopping');
  assert.equal(reissued.consentState, 'granted');
  assertAdvanced(active, reissued);
  const stopIntent = hostIntent(h.store, active);
  assert.equal(stopIntent.action, 'stop');
  assert.equal(stopIntent.sessionId, intent.sessionId);
  assert.equal(stopIntent.version, active.version);
  assert.deepEqual(stopIntent.permissions, VIEW_ONLY);

  expectFailure(() => start(h.store, ALICE, active));
  expectFailure(() => start(h.store, ALICE, reissued));
  expectFailure(() =>
    h.store.confirmHost(hostReceipt(h.store, active, 'connected')),
  );
  for (const overrides of [
    { sessionId: randomUUID() },
    { version: reissued.version },
    { ownerId: BOB.id },
    { permissions: FULL_ACCESS },
  ]) {
    expectFailure(() =>
      h.store.confirmHost(hostReceipt(h.store, active, 'stopped', overrides)),
    );
    const current = customerTicket(h.store, { action: 'status', key });
    assert.equal(current.hostState, 'stopping');
    assert.equal(current.version, reissued.version);
    assert.deepEqual(current.permissions, FULL_ACCESS);
  }
  const stopReceipt = hostReceipt(h.store, active, 'stopped');
  const stopped = h.store.confirmHost(stopReceipt);
  assert.equal(stopped.hostState, 'stopped');
  assert.equal(stopped.version, reissued.version);
  expectFailure(() => h.store.confirmHost(stopReceipt));
  expectFailure(() => start(h.store, ALICE, active));

  const restarted = start(h.store, ALICE, reissued);
  assert.equal(restarted.hostState, 'starting');
  assert.equal(restarted.version, reissued.version + 1);
  const nextIntent = hostIntent(h.store, restarted);
  assert.notEqual(nextIntent.sessionId, intent.sessionId);
  expectFailure(() =>
    h.store.confirmHost(hostReceipt(h.store, restarted, 'connected', {
      sessionId: intent.sessionId,
    })),
  );
  const restartedConnectedReceipt = hostReceipt(h.store, restarted, 'connected');
  const connected = h.store.confirmHost(restartedConnectedReceipt);
  assert.equal(connected.hostState, 'connected');
  expectFailure(() => h.store.confirmHost(restartedConnectedReceipt));
});

test('connected deadline expiry is atomic, marks stopping, and audits once across a failed read', (t) => {
  const h = createHarness(t, { requireConsentVersion: true });
  const key = randomUUID();
  const claimed = claim(h.store, ALICE, createTicket(h.store, key));
  const issued = issueStrict(h.store, key, claimed, VIEW_ONLY);
  const active = start(h.store, ALICE, issued);
  const startIntent = hostIntent(h.store, active);
  const connected = h.store.confirmHost(hostReceipt(h.store, active, 'connected'));
  assert.equal(connected.hostState, 'connected');

  const auditBefore = h.store.audit(active.id).length;
  h.clock.advance(CODE_TTL);
  const expiryTime = h.clock.now();
  // Maintenance commits even though this read fails afterwards.
  expectFailure(() =>
    h.store.customer({ action: 'status', key: randomUUID() }),
  );

  const auditAfterFailure = h.store.audit(active.id);
  assert.equal(auditAfterFailure.length, auditBefore + 1);
  const expiryAudit = auditAfterFailure[auditAfterFailure.length - 1];
  assert.equal(expiryAudit.action, 'consent_expired');
  assert.equal(expiryAudit.actor, 'system');
  assert.equal(expiryAudit.version, connected.version + 1);
  assert.equal(expiryAudit.at, expiryTime);

  const expired = customerTicket(h.store, { action: 'status', key });
  assertValidTicket(expired, { key });
  assert.equal(expired.state, 'assigned');
  assert.equal(expired.consentState, 'expired');
  assert.equal(expired.version, connected.version + 1);
  assert.equal(expired.code, null);
  assert.equal(expired.codeExpiresAt, null);
  assert.deepEqual(expired.permissions, NO_GRANTS);
  assert.equal(expired.hostState, 'stopping');
  assert.equal(expired.hostUpdatedAt, expiryTime);
  assertAdvanced(connected, expired);

  // Further reads do not double-audit or advance again.
  assert.equal(h.store.customer({ action: 'status', key }).ticket.version, expired.version);
  assert.equal(h.store.audit(active.id).length, auditBefore + 1);

  const expiredIntent = hostIntent(h.store, active);
  assert.equal(expiredIntent.action, 'stop');
  assert.equal(expiredIntent.sessionId, startIntent.sessionId);
  assert.equal(expiredIntent.version, active.version);
  expectFailure(() =>
    h.store.confirmHost(hostReceipt(h.store, active, 'connected')),
  );
  expectFailure(() => start(h.store, ALICE, expired));
  const stopReceipt = hostReceipt(h.store, active, 'stopped');
  const stopped = h.store.confirmHost(stopReceipt);
  assert.equal(stopped.hostState, 'stopped');
  assert.equal(stopped.consentState, 'expired');
  expectFailure(() => h.store.confirmHost(stopReceipt));

  const reissued = issueStrict(h.store, key, stopped, VIEW_ONLY);
  const restarted = start(h.store, ALICE, reissued);
  assert.equal(restarted.state, 'active');
  assert.equal(restarted.hostState, 'starting');
  assert.notEqual(hostIntent(h.store, restarted).sessionId, startIntent.sessionId);
});

test('strict start requires a recorded grant matching owner, version, and permissions', (t) => {
  const h = createHarness(t, { requireConsentVersion: true });
  const key = randomUUID();
  const waiting = createTicket(h.store, key);
  const issuedBeforeClaim = issueStrict(h.store, key, waiting, VIEW_ONLY);
  assert.equal(issuedBeforeClaim.ownerId, null);
  const claimed = claim(h.store, ALICE, issuedBeforeClaim);
  expectFailure(() => start(h.store, ALICE, claimed));

  const issued = issueStrict(h.store, key, claimed, VIEW_ONLY);
  const active = start(h.store, ALICE, issued);
  assert.equal(active.state, 'active');

  // Legacy lifecycle row with only code/permission columns and no recorded
  // grant owner/version/deadline must force reconsent.
  const key2 = randomUUID();
  const claimed2 = claim(h.store, ALICE, createTicket(h.store, key2));
  const issued2 = issueStrict(h.store, key2, claimed2, VIEW_ONLY);
  const active2 = start(h.store, ALICE, issued2);
  assert.equal(active2.state, 'active');
  const stop2 = hostReceipt(h.store, active2, 'stopped');
  h.store.confirmHost(stop2);
  // Stopping consumed the start consent; reissue so the legacy fixture below
  // still carries ticket code/permission columns with no recorded grant.
  const legacyIssued = issueStrict(
    h.store,
    key2,
    customerTicket(h.store, { action: 'status', key: key2 }),
    VIEW_ONLY,
  );
  assert.ok(legacyIssued.code);

  h.store.close();
  const db1 = new DatabaseSync(h.filename);
  try {
    db1
      .prepare(
        `UPDATE support_ticket_state
            SET request_version = NULL, request_owner_id = NULL,
                request_deadline = NULL, request_permissions = NULL, request_at = NULL
          WHERE site = ? AND ticket_id = ?`
      )
      .run(SITE, active2.id);
  } finally {
    db1.close();
  }
  h.reopen();
  const legacyTicket = customerTicket(h.store, { action: 'status', key: key2 });
  assert.equal(legacyTicket.consentState, 'granted');
  expectFailure(() => start(h.store, ALICE, legacyTicket));
  const grantedAgain = issueStrict(h.store, key2, legacyTicket, VIEW_ONLY);
  assert.equal(start(h.store, ALICE, grantedAgain).state, 'active');

  // Missing lifecycle row entirely: never infer granted from ticket columns.
  const key3 = randomUUID();
  const claimed3 = claim(h.store, ALICE, createTicket(h.store, key3));
  const issued3 = issueStrict(h.store, key3, claimed3, VIEW_ONLY);
  assert.ok(issued3.code);
  h.store.close();
  const db2 = new DatabaseSync(h.filename);
  try {
    db2
      .prepare('DELETE FROM support_ticket_state WHERE site = ? AND ticket_id = ?')
      .run(SITE, issued3.id);
  } finally {
    db2.close();
  }
  h.reopen();
  const missingLifecycle = customerTicket(h.store, { action: 'status', key: key3 });
  assert.equal(missingLifecycle.consentState, 'none');
  assert.ok(missingLifecycle.code);
  expectFailure(() => start(h.store, ALICE, missingLifecycle));
  const reconsented = issueStrict(h.store, key3, missingLifecycle, VIEW_ONLY);
  assert.equal(reconsented.consentState, 'granted');
  assert.equal(start(h.store, ALICE, reconsented).state, 'active');
});

test('terminal rows with pending stop survive retention and capacity until proven stopped', (t) => {
  const h = createHarness(t, { requireConsentVersion: true });
  const key = randomUUID();
  const claimed = claim(h.store, ALICE, createTicket(h.store, key));
  const issued = issueStrict(h.store, key, claimed, VIEW_ONLY);
  const active = start(h.store, ALICE, issued);
  const intent = hostIntent(h.store, active);
  const closed = close(h.store, ALICE, active);
  assert.equal(closed.state, 'closed');
  assert.equal(closed.hostState, 'stopping');

  // Age pruning must retain the row beyond the normal terminal retention.
  h.clock.advance(DAY + 1);
  const stillPresent = customerTicket(h.store, { action: 'status', key });
  assert.equal(stillPresent.state, 'closed');
  assert.equal(stillPresent.hostState, 'stopping');
  assert.equal(stillPresent.version, closed.version);

  // Capacity pruning must also skip pending-stop terminal rows. Fill to the
  // ticket cap with terminal rows while this one is stopping, then push over
  // the cap with one more create.
  const fillerDb = new DatabaseSync(h.filename);
  try {
    fillerDb.exec('BEGIN IMMEDIATE');
    const insert = fillerDb.prepare(
      `INSERT INTO support_tickets
        (id, site, key_hash, request_hash, topic, name, note, state, version,
         created_at, expires_at, owner_id, code, code_expires_at, permissions, terminal_at)
       VALUES (?, ?, ?, ?, 'apple', '', '', 'cancelled', 1, ?, ?, NULL, NULL, NULL, ?, ?)`
    );
    const tNow = h.clock.now();
    for (let index = 0; index < 1999; index += 1) {
      insert.run(
        randomUUID(),
        SITE,
        `filler-key-${index}`,
        `filler-request-${index}`,
        tNow,
        tNow + DAY,
        JSON.stringify(NO_GRANTS),
        tNow
      );
    }
    fillerDb.exec('COMMIT');
  } finally {
    fillerDb.close();
  }
  const extra = createTicket(h.store, randomUUID());
  assert.ok(extra.id);
  // The stopping row is still retained even though it is the oldest terminal.
  const afterCapacity = customerTicket(h.store, { action: 'status', key });
  assert.equal(afterCapacity.id, closed.id);
  assert.equal(afterCapacity.hostState, 'stopping');

  // The trusted stop is accepted long after retention and restarts retention
  // from the stop time.
  const stopReceipt = hostReceipt(h.store, active, 'stopped');
  assert.equal(stopReceipt.sessionId, intent.sessionId);
  const stopped = h.store.confirmHost(stopReceipt);
  assert.equal(stopped.hostState, 'stopped');
  assert.equal(customerTicket(h.store, { action: 'status', key }).state, 'closed');

  h.clock.advance(DAY - 1);
  assert.equal(customerTicket(h.store, { action: 'status', key }).id, closed.id);
  h.clock.advance(2);
  expectFailure(() => h.store.customer({ action: 'status', key }));
});

test('host state, audit, and restart preserve exact scoped evidence without secrets', (t) => {
  const h = createHarness(t, { requireConsentVersion: true });
  const key = randomUUID();
  const name = 'Private Customer Name';
  const note = 'private-note-value';
  const waiting = createTicket(h.store, key, { name, note });
  const claimed = claim(h.store, ALICE, waiting);
  const issued = issueStrict(h.store, key, claimed, VIEW_ONLY);
  const active = start(h.store, ALICE, issued);
  const activeIntent = hostIntent(h.store, active);
  const sessionId = activeIntent.sessionId;
  assert.match(sessionId, UUID_RE);
  const connected = h.store.confirmHost(hostReceipt(h.store, active, 'connected'));
  assert.ok(
    !JSON.stringify(connected).includes(sessionId),
    'customer/staff ticket results must not expose the host session id',
  );
  const advisorView = h.store.advisor(ALICE, { action: 'list' }).items.find(
    (item) => item.id === active.id,
  );
  assert.ok(advisorView);
  assert.ok(!JSON.stringify(advisorView).includes(sessionId));

  h.reopen();
  const persisted = customerTicket(h.store, { action: 'status', key });
  assert.equal(persisted.hostState, 'connected');
  assert.equal(persisted.hostUpdatedAt, h.clock.now());
  assert.equal(persisted.consentState, 'granted');
  assert.equal(persisted.version, connected.version);

  const auditBefore = h.store.audit(persisted.id);
  for (const row of auditBefore) {
    assert.deepEqual(Object.keys(row).sort(), ['action', 'actor', 'at', 'version'].sort());
    assert.ok(Number.isInteger(row.version) && row.version >= 1);
    assert.ok(Number.isInteger(row.at));
  }
  assert.ok(auditBefore.some((row) => row.action === 'create' && row.actor === 'customer'));
  assert.ok(auditBefore.some((row) => row.action === 'claim' && row.actor === ALICE.id));
  assert.ok(auditBefore.some((row) => row.action === 'issue' && row.actor === 'customer'));
  assert.ok(auditBefore.some((row) => row.action === 'start' && row.actor === ALICE.id));
  assert.ok(auditBefore.some((row) => row.action === 'host_connected' && row.actor === 'host'));
  const serializedBefore = JSON.stringify(auditBefore);
  for (const secret of [key, name, note, sessionId, 'allowViewScreen']) {
    assert.ok(!serializedBefore.includes(secret), `audit leaked ${secret}`);
  }

  assert.equal(h.store.hostIntent(active.id), null);
  const stopReceipt = {
    id: active.id,
    version: activeIntent.version,
    ownerId: activeIntent.ownerId,
    sessionId: activeIntent.sessionId,
    outcome: 'stopped',
    permissions: activeIntent.permissions,
  };
  assert.equal(stopReceipt.sessionId, sessionId);
  const stopped = h.store.confirmHost(stopReceipt);
  assert.equal(stopped.hostState, 'stopped');
  const closed = close(h.store, ALICE, stopped);
  assert.equal(closed.state, 'closed');
  const actions = h.store.audit(persisted.id).map((row) => row.action);
  for (const expected of ['create', 'claim', 'issue', 'start', 'host_connected', 'host_stopped', 'close']) {
    assert.ok(actions.includes(expected), `missing audit action ${expected}`);
  }

  h.reopen();
  assert.equal(customerTicket(h.store, { action: 'status', key }).state, 'closed');
  assert.ok(h.store.audit(persisted.id).length >= auditBefore.length);

  const other = openTicketStore({
    filename: h.filename,
    site: 'support-site-b',
    now: h.clock.now,
    members: [{ id: ALICE.id, site: 'support-site-b' }],
  });
  try {
    assert.deepEqual(other.audit(persisted.id), []);
    const otherTicket = createTicket(other, key);
    assert.notEqual(otherTicket.id, persisted.id);
    assert.equal(other.audit(otherTicket.id).length, 1);
    expectFailure(() => other.confirmHost(stopReceipt));
  } finally {
    other.close();
  }
});

test('offboarding while connected moves the ticket to waiting and preserves the exact stop session', (t) => {
  const eligible = new Set([ALICE.id, BOB.id]);
  const h = createHarness(t, {
    requireConsentVersion: true,
    isStaffEligible: (id) => eligible.has(id),
  });
  const key = randomUUID();
  const claimed = claim(h.store, ALICE, createTicket(h.store, key));
  const issued = issueStrict(h.store, key, claimed, VIEW_ONLY);
  const active = start(h.store, ALICE, issued);
  const intent = hostIntent(h.store, active);
  const connected = h.store.confirmHost(hostReceipt(h.store, active, 'connected'));
  assert.equal(connected.hostState, 'connected');
  const invitation = h.store.advisor(ALICE, { action: 'invite' });

  const auditBefore = h.store.audit(active.id).length;
  eligible.delete(ALICE.id);
  const offboarded = customerTicket(h.store, { action: 'status', key });
  assertValidTicket(offboarded, { key });
  assert.equal(offboarded.state, 'waiting');
  assert.equal(offboarded.ownerId, null);
  assert.equal(offboarded.code, null);
  assert.equal(offboarded.codeExpiresAt, null);
  assert.deepEqual(offboarded.permissions, NO_GRANTS);
  assert.equal(offboarded.consentState, 'none');
  assert.equal(offboarded.hostState, 'stopping');
  assert.equal(offboarded.hostUpdatedAt, h.clock.now());
  assert.equal(offboarded.version, connected.version + 1);
  assertAdvanced(connected, offboarded);

  const auditAfter = h.store.audit(active.id);
  assert.equal(auditAfter.length, auditBefore + 1);
  const offboardAudit = auditAfter[auditAfter.length - 1];
  assert.equal(offboardAudit.action, 'offboard');
  assert.equal(offboardAudit.actor, 'system');
  assert.equal(offboardAudit.version, offboarded.version);
  assert.equal(offboardAudit.at, h.clock.now());

  // Renewed access never restores the ticket, and old invitations are dead.
  eligible.add(ALICE.id);
  const renewed = customerTicket(h.store, { action: 'status', key });
  assert.equal(renewed.state, 'waiting');
  assert.equal(renewed.ownerId, null);
  assert.equal(renewed.version, offboarded.version);
  expectFailure(() =>
    createTicket(h.store, randomUUID(), { topic: 'apple', agentCode: invitation.agentCode }),
  );

  // The original trusted session is still the one that must stop.
  const stopIntent = hostIntent(h.store, active);
  assert.equal(stopIntent.action, 'stop');
  assert.equal(stopIntent.sessionId, intent.sessionId);
  assert.equal(stopIntent.ownerId, ALICE.id);
  assert.equal(stopIntent.version, active.version);
  assert.deepEqual(stopIntent.permissions, VIEW_ONLY);
  expectFailure(() =>
    h.store.confirmHost(
      hostReceipt(h.store, active, 'stopped', { sessionId: randomUUID() }),
    ),
  );
  const stopped = h.store.confirmHost(hostReceipt(h.store, active, 'stopped'));
  assertValidTicket(stopped, { key });
  assert.equal(stopped.hostState, 'stopped');
  assert.equal(stopped.state, 'waiting');
  assert.equal(stopped.ownerId, null);
  assert.equal(stopped.consentState, 'none');
  assert.deepEqual(stopped.permissions, NO_GRANTS);
  assert.equal(stopped.version, offboarded.version);
});

test('invitations from offboarded advisers are refused and invalidated permanently', (t) => {
  const eligible = new Set([ALICE.id, BOB.id]);
  const h = createHarness(t, { isStaffEligible: (id) => eligible.has(id) });
  const invitation = h.store.advisor(ALICE, { action: 'invite' });

  eligible.delete(ALICE.id);
  expectFailure(() =>
    createTicket(h.store, randomUUID(), { topic: 'peach', agentCode: invitation.agentCode }),
  );

  eligible.add(ALICE.id);
  expectFailure(() =>
    createTicket(h.store, randomUUID(), { topic: 'peach', agentCode: invitation.agentCode }),
  );
});

test('handoff targets are revalidated against current staff eligibility', (t) => {
  const eligible = new Set([ALICE.id, BOB.id]);
  let failBob = false;
  const h = createHarness(t, {
    isStaffEligible: (id) => {
      if (id === BOB.id && failBob) throw new Error('registry unavailable');
      return eligible.has(id);
    },
  });
  const key = randomUUID();
  const claimed = claim(h.store, ALICE, createTicket(h.store, key));

  eligible.delete(BOB.id);
  expectFailure(() =>
    advisorTicket(h.store, ALICE, {
      action: 'handoff',
      id: claimed.id,
      version: claimed.version,
      to: BOB.id,
    }),
  );
  const afterRefusal = customerTicket(h.store, { action: 'status', key });
  assert.equal(afterRefusal.state, 'assigned');
  assert.equal(afterRefusal.ownerId, ALICE.id);
  assert.equal(afterRefusal.version, claimed.version);

  failBob = true;
  expectFailure(() =>
    advisorTicket(h.store, ALICE, {
      action: 'handoff',
      id: claimed.id,
      version: claimed.version,
      to: BOB.id,
    }),
  );
  assert.equal(customerTicket(h.store, { action: 'status', key }).version, claimed.version);

  failBob = false;
  eligible.add(BOB.id);
  const handed = advisorTicket(h.store, ALICE, {
    action: 'handoff',
    id: claimed.id,
    version: claimed.version,
    to: BOB.id,
  });
  assert.equal(handed.ownerId, BOB.id);
  assert.equal(handed.state, 'assigned');
});

test('thrown eligibility checks do not offboard owners and keep customer cancel and revoke usable', (t) => {
  const eligible = new Set([ALICE.id, BOB.id]);
  let checkerFails = false;
  const h = createHarness(t, {
    requireConsentVersion: true,
    isStaffEligible: (id) => {
      if (checkerFails) throw new Error('registry unavailable');
      return eligible.has(id);
    },
  });

  const cancelKey = randomUUID();
  const cancelClaimed = claim(h.store, ALICE, createTicket(h.store, cancelKey));
  const cancelIssued = issueStrict(h.store, cancelKey, cancelClaimed, VIEW_ONLY);
  const cancelActive = start(h.store, ALICE, cancelIssued);
  h.store.confirmHost(hostReceipt(h.store, cancelActive, 'connected'));

  const revokeKey = randomUUID();
  const revokeClaimed = claim(h.store, ALICE, createTicket(h.store, revokeKey));
  const revokeIssued = issueStrict(h.store, revokeKey, revokeClaimed, VIEW_ONLY);

  checkerFails = true;
  const cancelled = customerTicket(h.store, { action: 'cancel', key: cancelKey });
  assert.equal(cancelled.state, 'cancelled');
  assert.equal(cancelled.ownerId, ALICE.id);
  assert.equal(cancelled.hostState, 'stopping');
  assert.ok(
    h.store.audit(cancelClaimed.id).some((row) => row.action === 'cancel'),
    'cancel must still be recorded while eligibility is unavailable',
  );
  assert.ok(
    !h.store.audit(cancelClaimed.id).some((row) => row.action === 'offboard'),
    'a thrown checker must not be treated as an offboarding',
  );

  const revoked = revoke(h.store, revokeKey, revokeIssued);
  assert.equal(revoked.state, 'assigned');
  assert.equal(revoked.ownerId, ALICE.id);
  assert.equal(revoked.consentState, 'revoked');
  assert.ok(
    !h.store.audit(revokeClaimed.id).some((row) => row.action === 'offboard'),
    'revoke must survive eligibility failures without deleting ownership',
  );

  // Once the checker recovers, an eligible owner is left alone; a later
  // authoritative false result still offboards.
  checkerFails = false;
  const stillAssigned = customerTicket(h.store, { action: 'status', key: revokeKey });
  assert.equal(stillAssigned.ownerId, ALICE.id);
  assert.equal(stillAssigned.state, 'assigned');
  eligible.delete(ALICE.id);
  const nowOffboarded = customerTicket(h.store, { action: 'status', key: revokeKey });
  assert.equal(nowOffboarded.state, 'waiting');
  assert.equal(nowOffboarded.ownerId, null);
});

test('eligibility is cached within one call and rechecked on the next call', (t) => {
  const calls = [];
  const h = createHarness(t, {
    isStaffEligible: (id) => {
      calls.push(id);
      return true;
    },
  });
  const keyA = randomUUID();
  const keyB = randomUUID();
  const claimedA = claim(h.store, ALICE, createTicket(h.store, keyA));
  const claimedB = claim(h.store, ALICE, createTicket(h.store, keyB));
  assert.ok(claimedA.id);
  assert.ok(claimedB.id);
  h.store.advisor(ALICE, { action: 'invite' });

  calls.length = 0;
  h.store.advisor(BOB, { action: 'list' });
  assert.equal(calls.filter((id) => id === ALICE.id).length, 1);
  assert.equal(calls.filter((id) => id === BOB.id).length, 1);

  h.store.advisor(BOB, { action: 'list' });
  assert.equal(calls.filter((id) => id === ALICE.id).length, 2);
  assert.equal(calls.filter((id) => id === BOB.id).length, 2);
});

test('advisor requires positive caller eligibility before rememberMember or any action', (t) => {
  const mode = new Map([[ALICE.id, 'eligible'], [BOB.id, 'ineligible']]);
  const h = createHarness(t, {
    members: null,
    isStaffEligible: (id) => {
      const verdict = mode.get(id);
      if (verdict === 'unknown') throw new Error('registry unavailable');
      if (verdict === 'malformed') return null;
      return verdict === 'eligible';
    },
  });
  const key = randomUUID();
  const waiting = createTicket(h.store, key);
  const auditBefore = h.store.audit(waiting.id).length;

  for (const attempt of [
    () => h.store.advisor(BOB, { action: 'list' }),
    () => h.store.advisor(BOB, { action: 'invite' }),
    () => advisorTicket(h.store, BOB, { action: 'claim', id: waiting.id, version: waiting.version }),
  ]) {
    assert.throws(attempt, (error) => {
      assert.equal(error.status, 403);
      assert.equal(error.code, 'forbidden');
      return true;
    });
  }
  const afterDenied = customerTicket(h.store, { action: 'status', key });
  assert.equal(afterDenied.state, 'waiting');
  assert.equal(afterDenied.ownerId, null);
  assert.equal(afterDenied.version, waiting.version);
  assert.equal(h.store.audit(waiting.id).length, auditBefore);

  for (const verdict of ['unknown', 'malformed']) {
    mode.set(BOB.id, verdict);
    for (const attempt of [
      () => h.store.advisor(BOB, { action: 'list' }),
      () => h.store.advisor(BOB, { action: 'invite' }),
      () => advisorTicket(h.store, BOB, { action: 'claim', id: waiting.id, version: waiting.version }),
    ]) {
      assert.throws(attempt, (error) => {
        assert.equal(error.status, 409);
        assert.equal(error.code, 'conflict');
        return true;
      });
    }
  }
  assert.equal(customerTicket(h.store, { action: 'status', key }).version, waiting.version);

  // Denied/unknown callers were never remembered as members, and an unknown
  // target verdict still fails closed instead of trusting remembered storage.
  const claimed = claim(h.store, ALICE, waiting);
  for (const verdict of ['unknown', 'malformed']) {
    mode.set(BOB.id, verdict);
    assert.throws(
      () => advisorTicket(h.store, ALICE, {
        action: 'handoff',
        id: claimed.id,
        version: claimed.version,
        to: BOB.id,
      }),
      (error) => {
        assert.equal(error.status, 409);
        assert.equal(error.code, 'conflict');
        return true;
      },
    );
  }

  // A current positive eligibility verdict is authoritative for handoff even
  // when the target has never been remembered as a member.
  mode.set(BOB.id, 'eligible');
  const handed = advisorTicket(h.store, ALICE, {
    action: 'handoff',
    id: claimed.id,
    version: claimed.version,
    to: BOB.id,
  });
  assert.equal(handed.ownerId, BOB.id);

  // A previous positive result does not authorize a later call once the
  // caller loses eligibility; maintenance offboards the owner first.
  mode.set(BOB.id, 'ineligible');
  assert.throws(
    () => h.store.advisor(BOB, { action: 'list' }),
    (error) => {
      assert.equal(error.status, 403);
      return true;
    },
  );
  const offboarded = customerTicket(h.store, { action: 'status', key });
  assert.equal(offboarded.state, 'waiting');
  assert.equal(offboarded.ownerId, null);
});

test('unknown eligibility preserves owner assignments, consent, and invitations; explicit loss offboards', (t) => {
  let verdict = 'eligible';
  const h = createHarness(t, {
    requireConsentVersion: true,
    isStaffEligible: (id) => {
      if (id !== ALICE.id) return true;
      if (verdict === 'unknown') throw new Error('registry unavailable');
      if (verdict === 'malformed') return null;
      return verdict === 'eligible';
    },
  });
  const key = randomUUID();
  const claimed = claim(h.store, ALICE, createTicket(h.store, key));
  const issued = issueStrict(h.store, key, claimed, VIEW_ONLY);
  const active = start(h.store, ALICE, issued);
  const startIntent = hostIntent(h.store, active);
  const connected = h.store.confirmHost(hostReceipt(h.store, active, 'connected'));
  assert.equal(connected.hostState, 'connected');
  const invitation = h.store.advisor(ALICE, { action: 'invite' });

  for (const transient of ['unknown', 'malformed']) {
    verdict = transient;
    const tNow = customerTicket(h.store, { action: 'status', key });
    assert.equal(tNow.state, 'active');
    assert.equal(tNow.ownerId, ALICE.id);
    assert.equal(tNow.consentState, 'granted');
    assert.equal(tNow.hostState, 'connected');
    assert.equal(tNow.version, connected.version);
    assert.ok(!h.store.audit(active.id).some((row) => row.action === 'offboard'));
    assert.equal(
      h.store.confirmedSession(ALICE, active.id, active.version),
      null,
      'unknown eligibility is not a positive confirmation grant',
    );
    expectFailure(() =>
      createTicket(h.store, randomUUID(), {
        topic: 'apple',
        agentCode: invitation.agentCode,
      }),
    );
    assert.equal(
      customerTicket(h.store, { action: 'status', key }).version,
      connected.version,
      'unknown invitation check must not delete the invitation or mutate state',
    );
  }

  // Restoring eligibility keeps the same ownership, consent, and pending
  // invitation; the invitation is still usable.
  verdict = 'eligible';
  assert.equal(
    h.store.confirmedSession(ALICE, active.id, active.version),
    startIntent.sessionId,
  );
  const invited = createTicket(h.store, randomUUID(), {
    topic: 'apple',
    agentCode: invitation.agentCode,
  });
  assert.equal(invited.ownerId, ALICE.id);
  assert.equal(invited.state, 'assigned');

  // Customer cancellation and revoke still work during an outage, and the
  // trusted stop receipt is accepted without depending on eligibility.
  const cancelKey = randomUUID();
  const cancelClaimed = claim(h.store, ALICE, createTicket(h.store, cancelKey));
  const cancelIssued = issueStrict(h.store, cancelKey, cancelClaimed, VIEW_ONLY);
  const cancelActive = start(h.store, ALICE, cancelIssued);
  const cancelIntent = hostIntent(h.store, cancelActive);
  const revokeKey = randomUUID();
  const revokeClaimed = claim(h.store, ALICE, createTicket(h.store, revokeKey));
  const revokeIssued = issueStrict(h.store, revokeKey, revokeClaimed, VIEW_ONLY);
  const finalInvitation = h.store.advisor(ALICE, { action: 'invite' });

  verdict = 'malformed';
  const cancelled = customerTicket(h.store, { action: 'cancel', key: cancelKey });
  assert.equal(cancelled.state, 'cancelled');
  assert.equal(cancelled.ownerId, ALICE.id);
  assert.equal(cancelled.hostState, 'stopping');
  const revoked = revoke(h.store, revokeKey, revokeIssued);
  assert.equal(revoked.state, 'assigned');
  assert.equal(revoked.ownerId, ALICE.id);
  assert.equal(revoked.consentState, 'revoked');
  const stopped = h.store.confirmHost({
    id: cancelActive.id,
    version: cancelIntent.version,
    ownerId: cancelIntent.ownerId,
    sessionId: cancelIntent.sessionId,
    outcome: 'stopped',
    permissions: cancelIntent.permissions,
  });
  assert.equal(stopped.hostState, 'stopped');
  assert.equal(stopped.state, 'cancelled');
  assert.equal(stopped.ownerId, ALICE.id);
  assert.ok(!h.store.audit(cancelActive.id).some((row) => row.action === 'offboard'));

  // An explicit denial after prior unknown answers is authoritative and
  // offboards remaining live ownership and invitations.
  verdict = 'ineligible';
  const stillLive = customerTicket(h.store, { action: 'status', key: revokeKey });
  assert.equal(stillLive.state, 'waiting');
  assert.equal(stillLive.ownerId, null);
  assert.equal(stillLive.consentState, 'none');
  assert.ok(h.store.audit(revokeClaimed.id).some((row) => row.action === 'offboard'));
  expectFailure(() =>
    createTicket(h.store, randomUUID(), {
      topic: 'apple',
      agentCode: finalInvitation.agentCode,
    }),
  );
});

test('invitation consumption revalidates the issuer and keeps invitations on checker failure', (t) => {
  let failAlice = false;
  const h = createHarness(t, {
    isStaffEligible: (id) => {
      if (id === ALICE.id && failAlice) throw new Error('registry unavailable');
      return true;
    },
  });
  const invitation = h.store.advisor(ALICE, { action: 'invite' });
  const key = randomUUID();

  failAlice = true;
  expectFailure(() =>
    createTicket(h.store, key, { topic: 'banana', agentCode: invitation.agentCode }),
  );
  expectFailure(() => h.store.customer({ action: 'status', key }));

  failAlice = false;
  const assigned = createTicket(h.store, key, {
    topic: 'banana',
    agentCode: invitation.agentCode,
  });
  assert.equal(assigned.state, 'assigned');
  assert.equal(assigned.ownerId, ALICE.id);
});

test('offboarding persists even when the triggering mutation fails on the new version', (t) => {
  const eligible = new Set([ALICE.id, BOB.id]);
  const h = createHarness(t, {
    requireConsentVersion: true,
    isStaffEligible: (id) => eligible.has(id),
  });
  const key = randomUUID();
  const claimed = claim(h.store, ALICE, createTicket(h.store, key));
  const issued = issueStrict(h.store, key, claimed, VIEW_ONLY);

  eligible.delete(ALICE.id);
  // Maintenance offboards first (bumping the version); the customer body still
  // carries the pre-offboard version, so the withdrawal itself conflicts.
  expectFailure(() =>
    customerTicket(h.store, {
      action: 'revoke',
      key,
      version: issued.version,
      ownerId: issued.ownerId,
    }),
  );

  const persisted = customerTicket(h.store, { action: 'status', key });
  assert.equal(persisted.state, 'waiting');
  assert.equal(persisted.ownerId, null);
  assert.equal(persisted.version, issued.version + 1);
  assert.equal(persisted.consentState, 'none');
  assert.equal(persisted.code, null);
  assert.deepEqual(persisted.permissions, NO_GRANTS);
  const audit = h.store.audit(persisted.id);
  assert.equal(audit[audit.length - 1].action, 'offboard');
  assert.equal(
    audit.filter((row) => row.action === 'offboard').length,
    1,
    'offboarding is audited exactly once',
  );

  eligible.add(ALICE.id);
  const renewed = customerTicket(h.store, { action: 'status', key });
  assert.equal(renewed.state, 'waiting');
  assert.equal(renewed.ownerId, null);
  assert.equal(renewed.version, persisted.version);
});

test('legacy store without an eligibility checker preserves owned tickets and handoffs', (t) => {
  const h = createHarness(t);
  const key = randomUUID();
  const claimed = claim(h.store, ALICE, createTicket(h.store, key));
  const listed = customerTicket(h.store, { action: 'status', key });
  assert.equal(listed.state, 'assigned');
  assert.equal(listed.ownerId, ALICE.id);
  assert.equal(listed.version, claimed.version);

  const handed = advisorTicket(h.store, ALICE, {
    action: 'handoff',
    id: claimed.id,
    version: claimed.version,
    to: BOB.id,
  });
  assert.equal(handed.state, 'assigned');
  assert.equal(handed.ownerId, BOB.id);
  assert.ok(
    !h.store.audit(claimed.id).some((row) => row.action === 'offboard'),
    'legacy mode must not offboard without a checker',
  );
});

test('confirmedSession requires the exact active connected owner session and stays out of public projections', (t) => {
  const eligible = new Set([ALICE.id, BOB.id]);
  const h = createHarness(t, {
    requireConsentVersion: true,
    isStaffEligible: (id) => eligible.has(id),
  });
  const key = randomUUID();
  const claimed = claim(h.store, ALICE, createTicket(h.store, key));
  const issued = issueStrict(h.store, key, claimed, FULL_ACCESS);
  assert.equal(h.store.confirmedSession(ALICE, issued.id, issued.version), null);

  const active = start(h.store, ALICE, issued);
  const startIntent = hostIntent(h.store, active);
  assert.equal(
    h.store.confirmedSession(ALICE, active.id, active.version),
    null,
    'a starting session is not confirmed',
  );

  const connectedReceipt = hostReceipt(h.store, active, 'connected');
  const connected = h.store.confirmHost(connectedReceipt);
  assert.equal(connected.hostState, 'connected');
  assert.equal(connected.version, active.version);
  assert.equal(
    h.store.confirmedSession(ALICE, active.id, active.version),
    startIntent.sessionId,
  );
  assert.equal(
    h.store.confirmedSession(ALICE, active.id, active.version - 1),
    null,
  );
  assert.equal(h.store.confirmedSession(BOB, active.id, active.version), null);
  assert.equal(
    h.store.confirmedSession(
      { id: ALICE.id, site: 'other-site' },
      active.id,
      active.version,
    ),
    null,
  );
  assert.equal(h.store.confirmedSession(ALICE, randomUUID(), active.version), null);
  assert.equal(
    h.store.confirmedSession(ALICE, active.id, String(active.version)),
    null,
  );

  const customerView = customerTicket(h.store, { action: 'status', key });
  const staffView = h.store
    .advisor(ALICE, { action: 'list' })
    .items.find((item) => item.id === active.id);
  const handed = advisorTicket(h.store, ALICE, {
    action: 'handoff',
    id: active.id,
    version: active.version,
    to: BOB.id,
  });
  for (const view of [customerView, staffView, connected, handed]) {
    assert.ok(view);
    const serialized = JSON.stringify(view);
    assert.ok(
      !serialized.includes(startIntent.sessionId),
      'public ticket projection leaked the host session id',
    );
    assert.ok(!('sessionId' in view));
  }
  assert.equal(
    h.store.confirmedSession(ALICE, active.id, active.version),
    null,
    'handoff invalidates confirmation until the original session stops',
  );
  const stopIntent = hostIntent(h.store, active);
  assert.equal(stopIntent.action, 'stop');
  assert.equal(stopIntent.sessionId, startIntent.sessionId);
  const stopped = h.store.confirmHost(hostReceipt(h.store, active, 'stopped'));
  assert.equal(stopped.hostState, 'stopped');
  assert.ok(!JSON.stringify(stopped).includes(startIntent.sessionId));
  assert.equal(h.store.confirmedSession(ALICE, active.id, active.version), null);
});

test('starting and failed host sessions are not confirmed and always require stop', (t) => {
  const h = createHarness(t, { requireConsentVersion: true });
  const key = randomUUID();
  const claimed = claim(h.store, ALICE, createTicket(h.store, key));
  const issued = issueStrict(h.store, key, claimed, VIEW_ONLY);
  const active = start(h.store, ALICE, issued);
  const startIntent = hostIntent(h.store, active);
  assert.equal(startIntent.action, 'start');
  assert.equal(h.store.confirmedSession(ALICE, active.id, active.version), null);

  const failed = h.store.confirmHost(hostReceipt(h.store, active, 'failed'));
  assert.equal(failed.hostState, 'failed');
  assert.equal(h.store.confirmedSession(ALICE, active.id, active.version), null);

  const stopIntent = hostIntent(h.store, active);
  assert.equal(stopIntent.action, 'stop');
  assert.equal(stopIntent.sessionId, startIntent.sessionId);
  assert.equal(stopIntent.version, active.version);
  assert.equal(stopIntent.ownerId, ALICE.id);
  assert.deepEqual(stopIntent.permissions, VIEW_ONLY);
  const stopped = h.store.confirmHost(hostReceipt(h.store, active, 'stopped'));
  assert.equal(stopped.hostState, 'stopped');
  assert.equal(h.store.confirmedSession(ALICE, active.id, active.version), null);
});

test('hostIntent waits on unknown eligibility and connected sessions keep their owner through transient outages', (t) => {
  const eligible = new Set([ALICE.id, BOB.id]);
  let checkerFails = false;
  const h = createHarness(t, {
    requireConsentVersion: true,
    isStaffEligible: (id) => {
      if (checkerFails) throw new Error('registry unavailable');
      return eligible.has(id);
    },
  });
  const key = randomUUID();
  const claimed = claim(h.store, ALICE, createTicket(h.store, key));
  const issued = issueStrict(h.store, key, claimed, VIEW_ONLY);
  const active = start(h.store, ALICE, issued);
  const startIntent = hostIntent(h.store, active);
  const startReceipt = {
    id: active.id,
    version: startIntent.version,
    ownerId: startIntent.ownerId,
    sessionId: startIntent.sessionId,
    outcome: 'connected',
    permissions: startIntent.permissions,
  };

  checkerFails = true;
  assert.equal(
    h.store.hostIntent(active.id),
    null,
    'no start action while eligibility is unknown',
  );
  const duringOutage = customerTicket(h.store, { action: 'status', key });
  assert.equal(duringOutage.state, 'active');
  assert.equal(duringOutage.ownerId, ALICE.id);
  assert.equal(duringOutage.hostState, 'starting');
  assert.ok(!h.store.audit(active.id).some((row) => row.action === 'offboard'));
  expectFailure(() => h.store.confirmHost({ ...startReceipt }));
  assert.equal(customerTicket(h.store, { action: 'status', key }).hostState, 'starting');

  checkerFails = false;
  const recoveredIntent = hostIntent(h.store, active);
  assert.equal(recoveredIntent.action, 'start');
  assert.equal(recoveredIntent.sessionId, startIntent.sessionId);
  const connected = h.store.confirmHost({ ...startReceipt });
  assert.equal(connected.hostState, 'connected');
  assert.equal(
    h.store.confirmedSession(ALICE, active.id, active.version),
    startIntent.sessionId,
  );

  checkerFails = true;
  assert.equal(
    h.store.hostIntent(active.id),
    null,
    'a healthy connected session needs no host action',
  );
  const outageConnected = customerTicket(h.store, { action: 'status', key });
  assert.equal(outageConnected.state, 'active');
  assert.equal(outageConnected.ownerId, ALICE.id);
  assert.equal(outageConnected.hostState, 'connected');
  assert.equal(outageConnected.version, connected.version);
  assert.ok(!h.store.audit(active.id).some((row) => row.action === 'offboard'));
  assert.equal(
    h.store.confirmedSession(ALICE, active.id, active.version),
    null,
    'confirmation requires positive eligibility',
  );

  // Stop evidence stays valid through the outage and does not change version.
  const stopped = h.store.confirmHost({ ...startReceipt, outcome: 'stopped' });
  assert.equal(stopped.hostState, 'stopped');
  assert.equal(stopped.state, 'assigned');
  assert.equal(stopped.ownerId, ALICE.id);
  assert.equal(stopped.version, connected.version);
});

test('expiry turns starting and connected hostIntents into exact stop actions', (t) => {
  const h = createHarness(t, { requireConsentVersion: true });

  const keyStart = randomUUID();
  const claimedStart = claim(h.store, ALICE, createTicket(h.store, keyStart));
  const issuedStart = issueStrict(h.store, keyStart, claimedStart, VIEW_ONLY);
  const activeStart = start(h.store, ALICE, issuedStart);
  const startIntent = hostIntent(h.store, activeStart);
  h.clock.advance(CODE_TTL);
  const expiredStartIntent = hostIntent(h.store, activeStart);
  assert.equal(expiredStartIntent.action, 'stop');
  assert.equal(expiredStartIntent.sessionId, startIntent.sessionId);
  assert.equal(expiredStartIntent.version, activeStart.version);
  assert.equal(expiredStartIntent.ownerId, ALICE.id);
  assert.deepEqual(expiredStartIntent.permissions, VIEW_ONLY);
  assert.equal(h.store.confirmedSession(ALICE, activeStart.id, activeStart.version), null);
  const expiredStart = customerTicket(h.store, { action: 'status', key: keyStart });
  assert.equal(expiredStart.hostState, 'stopping');
  assert.equal(expiredStart.consentState, 'expired');
  const stoppedStart = h.store.confirmHost(hostReceipt(h.store, activeStart, 'stopped'));
  assert.equal(stoppedStart.hostState, 'stopped');
  assert.equal(stoppedStart.version, expiredStart.version);

  h.clock.advance(MINUTE);
  const keyConnected = randomUUID();
  const connectedClaim = claim(h.store, ALICE, createTicket(h.store, keyConnected));
  const connectedIssued = issueStrict(h.store, keyConnected, connectedClaim, FULL_ACCESS);
  const active = start(h.store, ALICE, connectedIssued);
  const connectedIntent = hostIntent(h.store, active);
  const connectedReceipt = {
    id: active.id,
    version: connectedIntent.version,
    ownerId: connectedIntent.ownerId,
    sessionId: connectedIntent.sessionId,
    outcome: 'connected',
    permissions: connectedIntent.permissions,
  };
  const connected = h.store.confirmHost({ ...connectedReceipt });
  assert.equal(
    h.store.confirmedSession(ALICE, active.id, active.version),
    connectedIntent.sessionId,
  );
  h.clock.advance(CODE_TTL);
  const expiredIntent = hostIntent(h.store, active);
  assert.equal(expiredIntent.action, 'stop');
  assert.equal(expiredIntent.sessionId, connectedIntent.sessionId);
  assert.equal(expiredIntent.version, active.version);
  assert.equal(expiredIntent.ownerId, ALICE.id);
  assert.deepEqual(expiredIntent.permissions, FULL_ACCESS);
  assert.equal(h.store.confirmedSession(ALICE, active.id, active.version), null);
  expectFailure(() => h.store.confirmHost({ ...connectedReceipt }));
  const expired = customerTicket(h.store, { action: 'status', key: keyConnected });
  assert.equal(expired.hostState, 'stopping');
  assert.equal(expired.state, 'assigned');
  assert.equal(expired.version, connected.version + 1);
  const stopped = h.store.confirmHost(hostReceipt(h.store, active, 'stopped'));
  assert.equal(stopped.hostState, 'stopped');
  assert.equal(stopped.version, expired.version);
});

test('strict claim invalidates waiting unowned consent and requires fresh owner-bound consent', (t) => {
  const h = createHarness(t, { requireConsentVersion: true });
  const key = randomUUID();
  const waiting = createTicket(h.store, key);
  const preClaim = issueStrict(h.store, key, waiting, VIEW_ONLY);
  assert.equal(preClaim.state, 'waiting');
  assert.equal(preClaim.ownerId, null);
  assert.equal(preClaim.consentState, 'granted');
  assert.ok(preClaim.code);

  const claimed = claim(h.store, ALICE, preClaim);
  assert.equal(claimed.state, 'assigned');
  assert.equal(claimed.ownerId, ALICE.id);
  assert.equal(claimed.code, null);
  assert.equal(claimed.codeExpiresAt, null);
  assert.deepEqual(claimed.permissions, NO_GRANTS);
  assert.equal(claimed.consentState, 'none');
  assertAdvanced(preClaim, claimed);
  expectFailure(() => start(h.store, ALICE, claimed));

  const reissued = issueStrict(h.store, key, claimed, VIEW_ONLY);
  assert.equal(reissued.consentState, 'granted');
  assert.equal(reissued.ownerId, ALICE.id);
  assertAdvanced(claimed, reissued);
  const active = start(h.store, ALICE, reissued);
  assert.equal(active.state, 'active');
  assert.equal(active.ownerId, ALICE.id);
});

test('offboarding starting sessions stops the exact original binding and blocks confirmation', (t) => {
  const eligible = new Set([ALICE.id, BOB.id]);
  const h = createHarness(t, {
    requireConsentVersion: true,
    isStaffEligible: (id) => eligible.has(id),
  });
  const key = randomUUID();
  const claimed = claim(h.store, ALICE, createTicket(h.store, key));
  const issued = issueStrict(h.store, key, claimed, VIEW_ONLY);
  const active = start(h.store, ALICE, issued);
  const startIntent = hostIntent(h.store, active);

  eligible.delete(ALICE.id);
  const stopIntent = hostIntent(h.store, active);
  assert.equal(stopIntent.action, 'stop');
  assert.equal(stopIntent.sessionId, startIntent.sessionId);
  assert.equal(stopIntent.version, active.version);
  assert.equal(stopIntent.ownerId, ALICE.id);
  assert.deepEqual(stopIntent.permissions, VIEW_ONLY);
  const offboarded = customerTicket(h.store, { action: 'status', key });
  assert.equal(offboarded.state, 'waiting');
  assert.equal(offboarded.ownerId, null);
  assert.equal(offboarded.hostState, 'stopping');
  assert.equal(offboarded.consentState, 'none');
  assert.equal(h.store.confirmedSession(ALICE, active.id, active.version), null);

  eligible.add(ALICE.id);
  assert.equal(h.store.confirmedSession(ALICE, active.id, active.version), null);
  assert.equal(h.store.hostIntent(active.id).action, 'stop');
  const stopped = h.store.confirmHost(hostReceipt(h.store, active, 'stopped'));
  assert.equal(stopped.hostState, 'stopped');
  assert.equal(stopped.state, 'waiting');
  assert.equal(stopped.ownerId, null);
});

test('startup maintenance offboards removed members before any ticket request', (t) => {
  const eligible = new Set([ALICE.id, BOB.id]);
  const h = createHarness(t, {
    requireConsentVersion: true,
    isStaffEligible: (id) => eligible.has(id),
  });

  const assignedKey = randomUUID();
  const assignedClaimed = claim(h.store, ALICE, createTicket(h.store, assignedKey));
  const assignedIssued = issueStrict(h.store, assignedKey, assignedClaimed, VIEW_ONLY);
  const invitation = h.store.advisor(ALICE, { action: 'invite' });

  const activeKey = randomUUID();
  const activeClaimed = claim(h.store, ALICE, createTicket(h.store, activeKey));
  const activeIssued = issueStrict(h.store, activeKey, activeClaimed, VIEW_ONLY);
  const active = start(h.store, ALICE, activeIssued);
  const activeIntent = hostIntent(h.store, active);
  h.store.confirmHost(hostReceipt(h.store, active, 'connected'));

  eligible.delete(ALICE.id);
  h.reopen();
  // Restoring eligibility before any ticket request must not restore prior
  // ownership, consent, or the invitation revoked by startup maintenance.
  eligible.add(ALICE.id);

  const offboardedAssigned = customerTicket(h.store, { action: 'status', key: assignedKey });
  assert.equal(offboardedAssigned.state, 'waiting');
  assert.equal(offboardedAssigned.ownerId, null);
  assert.equal(offboardedAssigned.code, null);
  assert.equal(offboardedAssigned.codeExpiresAt, null);
  assert.deepEqual(offboardedAssigned.permissions, NO_GRANTS);
  assert.equal(offboardedAssigned.consentState, 'none');
  assert.equal(offboardedAssigned.version, assignedIssued.version + 1);
  assert.ok(
    h.store
      .audit(assignedIssued.id)
      .some((row) => row.action === 'offboard' && row.actor === 'system'),
  );

  const offboardedActive = customerTicket(h.store, { action: 'status', key: activeKey });
  assert.equal(offboardedActive.state, 'waiting');
  assert.equal(offboardedActive.ownerId, null);
  assert.equal(offboardedActive.hostState, 'stopping');
  assert.equal(offboardedActive.version, active.version + 1);
  const stopIntent = hostIntent(h.store, active);
  assert.equal(stopIntent.action, 'stop');
  assert.equal(stopIntent.sessionId, activeIntent.sessionId);
  assert.equal(stopIntent.version, active.version);
  assert.equal(stopIntent.ownerId, ALICE.id);
  assert.deepEqual(stopIntent.permissions, VIEW_ONLY);
  const stopped = h.store.confirmHost(hostReceipt(h.store, active, 'stopped'));
  assert.equal(stopped.hostState, 'stopped');
  assert.equal(stopped.state, 'waiting');
  assert.equal(stopped.version, offboardedActive.version);

  expectFailure(() =>
    createTicket(h.store, randomUUID(), {
      topic: 'apple',
      agentCode: invitation.agentCode,
    }),
  );
});

test('startup maintenance preserves ownership during outages and in legacy stores', (t) => {
  const eligible = new Set([ALICE.id, BOB.id]);
  let mode = 'eligible';
  const h = createHarness(t, {
    requireConsentVersion: true,
    isStaffEligible: (id) => {
      if (mode === 'throw') throw new Error('registry unavailable');
      if (mode === 'malformed') return null;
      return eligible.has(id);
    },
  });
  const key = randomUUID();
  const claimed = claim(h.store, ALICE, createTicket(h.store, key));
  const issued = issueStrict(h.store, key, claimed, VIEW_ONLY);

  for (const transient of ['throw', 'malformed']) {
    mode = transient;
    h.reopen();
    mode = 'eligible';
    const preserved = customerTicket(h.store, { action: 'status', key });
    assert.equal(preserved.state, 'assigned');
    assert.equal(preserved.ownerId, ALICE.id);
    assert.equal(preserved.consentState, 'granted');
    assert.equal(preserved.code, issued.code);
    assert.deepEqual(preserved.permissions, VIEW_ONLY);
    assert.equal(preserved.version, issued.version);
    assert.ok(!h.store.audit(issued.id).some((row) => row.action === 'offboard'));
  }

  // A valid restart with an eligible owner leaves version and ownership alone.
  h.reopen();
  const afterRestart = customerTicket(h.store, { action: 'status', key });
  assert.equal(afterRestart.version, issued.version);
  assert.equal(afterRestart.ownerId, ALICE.id);
  assert.equal(afterRestart.consentState, 'granted');
  assert.equal(afterRestart.code, issued.code);
  assert.ok(!h.store.audit(issued.id).some((row) => row.action === 'offboard'));

  const legacy = createHarness(t);
  const legacyKey = randomUUID();
  claim(legacy.store, ALICE, createTicket(legacy.store, legacyKey));
  const legacyIssued = issue(legacy.store, legacyKey, VIEW_ONLY);
  legacy.reopen();
  const legacyAfterRestart = customerTicket(legacy.store, { action: 'status', key: legacyKey });
  assert.equal(legacyAfterRestart.state, 'assigned');
  assert.equal(legacyAfterRestart.ownerId, ALICE.id);
  assert.equal(legacyAfterRestart.consentState, 'granted');
  assert.equal(legacyAfterRestart.code, legacyIssued.code);
  assert.deepEqual(legacyAfterRestart.permissions, VIEW_ONLY);
  assert.equal(legacyAfterRestart.version, legacyIssued.version);
  assert.ok(!legacy.store.audit(legacyIssued.id).some((row) => row.action === 'offboard'));
});

test('stopping a strict session invalidates its consumed consent and requires reissue', (t) => {
  const h = createHarness(t, { requireConsentVersion: true });
  const key = randomUUID();
  const claimed = claim(h.store, ALICE, createTicket(h.store, key));
  const issued = issueStrict(h.store, key, claimed, VIEW_ONLY);
  const active = start(h.store, ALICE, issued);
  const startIntent = hostIntent(h.store, active);
  const connected = h.store.confirmHost(hostReceipt(h.store, active, 'connected'));
  assert.equal(connected.hostState, 'connected');

  const stopReceipt = {
    id: active.id,
    version: startIntent.version,
    ownerId: startIntent.ownerId,
    sessionId: startIntent.sessionId,
    outcome: 'stopped',
    permissions: startIntent.permissions,
  };
  const stopped = h.store.confirmHost(stopReceipt);
  assert.equal(stopped.hostState, 'stopped');
  assert.equal(stopped.state, 'assigned');
  assert.equal(stopped.version, active.version);
  assert.equal(stopped.code, null);
  assert.equal(stopped.codeExpiresAt, null);
  assert.deepEqual(stopped.permissions, NO_GRANTS);
  assert.equal(stopped.consentState, 'expired');
  assert.equal(h.store.hostIntent(active.id), null);
  expectFailure(() => start(h.store, ALICE, stopped));
  expectFailure(() => h.store.confirmHost(stopReceipt));

  const reissued = issueStrict(h.store, key, stopped, VIEW_ONLY);
  assert.equal(reissued.consentState, 'granted');
  assert.ok(reissued.code);
  const restarted = start(h.store, ALICE, reissued);
  assert.equal(restarted.state, 'active');
  assert.equal(restarted.hostState, 'starting');
});

test('stopping preserves fresher reissued consent and legacy behavior', (t) => {
  const h = createHarness(t, { requireConsentVersion: true });
  const key = randomUUID();
  const claimed = claim(h.store, ALICE, createTicket(h.store, key));
  const issued = issueStrict(h.store, key, claimed, VIEW_ONLY);
  const active = start(h.store, ALICE, issued);
  const startIntent = hostIntent(h.store, active);
  const reissued = issueStrict(h.store, key, active, FULL_ACCESS);
  assert.equal(reissued.state, 'assigned');
  assert.equal(reissued.hostState, 'stopping');
  assert.equal(reissued.consentState, 'granted');
  assert.equal(reissued.version, active.version + 1);

  const stopped = h.store.confirmHost(hostReceipt(h.store, active, 'stopped'));
  assert.equal(stopped.hostState, 'stopped');
  assert.equal(stopped.ownerId, ALICE.id);
  assert.equal(stopped.consentState, 'granted');
  assert.equal(stopped.code, reissued.code);
  assert.equal(stopped.codeExpiresAt, reissued.codeExpiresAt);
  assert.deepEqual(stopped.permissions, FULL_ACCESS);
  assert.equal(stopped.version, reissued.version);
  const restarted = start(h.store, ALICE, reissued);
  assert.equal(restarted.state, 'active');
  assert.equal(restarted.hostState, 'starting');
  assert.notEqual(hostIntent(h.store, restarted).sessionId, startIntent.sessionId);

  // Legacy stores without strict consent versions keep the old behavior.
  const legacy = createHarness(t);
  const legacyKey = randomUUID();
  claim(legacy.store, ALICE, createTicket(legacy.store, legacyKey));
  const legacyIssued = issue(legacy.store, legacyKey, VIEW_ONLY);
  const legacyActive = start(legacy.store, ALICE, legacyIssued);
  const legacyStopped = legacy.store.confirmHost(
    hostReceipt(legacy.store, legacyActive, 'stopped'),
  );
  assert.equal(legacyStopped.state, 'assigned');
  assert.equal(legacyStopped.consentState, 'granted');
  assert.equal(legacyStopped.code, legacyIssued.code);
  assert.equal(start(legacy.store, ALICE, legacyStopped).state, 'active');
});

test('workflow-only store rejects start without mutation while claim, handoff, revoke, and close continue', (t) => {
  assert.throws(
    () => openTicketStore({ filename: ':memory:', site: SITE, workflowOnly: 'yes' }),
    /workflowOnly must be a boolean/,
  );
  const trusted = createHarness(t, { requireConsentVersion: true });
  assert.equal(trusted.store.hostStartAvailable, true);
  const h = createHarness(t, { requireConsentVersion: true, workflowOnly: true });
  assert.equal(h.store.hostStartAvailable, false);

  const key = randomUUID();
  const waiting = createTicket(h.store, key);
  const claimed = claim(h.store, ALICE, waiting);
  const issued = issueStrict(h.store, key, claimed, VIEW_ONLY);
  const auditBefore = h.store.audit(issued.id);
  const expectHostUnavailable = (run) => {
    let error;
    try {
      run();
    } catch (caught) {
      error = caught;
    }
    assert.ok(error instanceof Error, 'expected start to throw');
    assert.equal(error.status, 503);
    assert.equal(error.code, 'host-unavailable');
  };

  // Normal guards still run before host availability is reported.
  assert.throws(
    () => advisorTicket(h.store, BOB, {
      action: 'start', id: issued.id, version: issued.version,
    }),
    (error) => error.status === 404,
  );
  assert.throws(
    () => advisorTicket(h.store, ALICE, {
      action: 'start', id: issued.id, version: claimed.version,
    }),
    (error) => error.status === 409,
  );
  expectHostUnavailable(() => start(h.store, ALICE, issued));

  const after = customerTicket(h.store, { action: 'status', key });
  assertValidTicket(after, { key });
  assert.equal(after.state, 'assigned');
  assert.equal(after.ownerId, ALICE.id);
  assert.equal(after.version, issued.version);
  assert.equal(after.hostState, 'none');
  assert.equal(after.hostUpdatedAt, null);
  assert.equal(after.consentState, 'granted');
  assert.equal(after.code, issued.code);
  assert.equal(after.codeExpiresAt, issued.codeExpiresAt);
  assert.deepEqual(after.permissions, VIEW_ONLY);
  assert.deepEqual(h.store.audit(issued.id), auditBefore);
  assert.equal(h.store.audit(issued.id).some((row) => row.action === 'start'), false);
  assert.equal(h.store.hostIntent(issued.id), null);
  assert.equal(h.store.confirmedSession(ALICE, issued.id, issued.version), null);
  assert.equal('sessionId' in after, false);

  // A fresh consent with no view permission still conflicts before 503.
  const noConsentKey = randomUUID();
  const noConsentClaimed = claim(h.store, ALICE, createTicket(h.store, noConsentKey));
  const noConsentIssued = issueStrict(h.store, noConsentKey, noConsentClaimed, NO_GRANTS);
  assert.throws(
    () => start(h.store, ALICE, noConsentIssued),
    (error) => error.status === 409,
  );

  // Claim already ran; handoff of an assigned ticket, revoke, and close work.
  const handoffKey = randomUUID();
  const handoffClaimed = claim(h.store, ALICE, createTicket(h.store, handoffKey));
  const handed = advisorTicket(h.store, ALICE, {
    action: 'handoff',
    id: handoffClaimed.id,
    version: handoffClaimed.version,
    to: BOB.id,
  });
  assert.equal(handed.state, 'assigned');
  assert.equal(handed.ownerId, BOB.id);

  const revoked = revoke(h.store, key, after);
  assert.equal(revoked.state, 'assigned');
  assert.equal(revoked.ownerId, ALICE.id);
  assert.equal(revoked.consentState, 'revoked');
  assert.equal(revoked.version, issued.version + 1);
  const closed = close(h.store, ALICE, revoked);
  assert.equal(closed.state, 'closed');
  assert.equal(closed.version, revoked.version + 1);
  assert.ok(!h.store.audit(issued.id).some((row) => row.action === 'start'));
});

test('workflow-only reopen retains legacy starting host evidence without inferring a stop', (t) => {
  const h = createHarness(t, { requireConsentVersion: true });
  const handoffKey = randomUUID();
  const handoffClaimed = claim(h.store, ALICE, createTicket(h.store, handoffKey));
  const handoffIssued = issueStrict(h.store, handoffKey, handoffClaimed, VIEW_ONLY);
  const handoffActive = start(h.store, ALICE, handoffIssued);
  const handoffIntent = hostIntent(h.store, handoffActive);

  const closeKey = randomUUID();
  const closeClaimed = claim(h.store, ALICE, createTicket(h.store, closeKey));
  const closeIssued = issueStrict(h.store, closeKey, closeClaimed, VIEW_ONLY);
  const closeActive = start(h.store, ALICE, closeIssued);
  const closeIntent = hostIntent(h.store, closeActive);
  const handoffAudit = h.store.audit(handoffActive.id);
  const closeAudit = h.store.audit(closeActive.id);

  h.reopen({ workflowOnly: true });
  assert.equal(h.store.hostStartAvailable, false);

  for (const [key, active, intent, audit] of [
    [handoffKey, handoffActive, handoffIntent, handoffAudit],
    [closeKey, closeActive, closeIntent, closeAudit],
  ]) {
    const retained = customerTicket(h.store, { action: 'status', key });
    assert.equal(retained.state, 'active');
    assert.equal(retained.ownerId, ALICE.id);
    assert.equal(retained.hostState, 'starting');
    assert.equal(retained.version, active.version);
    assert.deepEqual(h.store.audit(active.id), audit);
    const retainedIntent = hostIntent(h.store, retained);
    assert.equal(retainedIntent.action, 'start');
    assert.equal(retainedIntent.sessionId, intent.sessionId);
    assert.equal(retainedIntent.version, active.version);
    assert.equal(retainedIntent.ownerId, ALICE.id);
    assert.deepEqual(retainedIntent.permissions, VIEW_ONLY);
    assert.equal(h.store.confirmedSession(ALICE, active.id, active.version), null);
  }

  const handed = advisorTicket(h.store, ALICE, {
    action: 'handoff',
    id: handoffActive.id,
    version: handoffActive.version,
    to: BOB.id,
  });
  assert.equal(handed.state, 'assigned');
  assert.equal(handed.ownerId, BOB.id);
  assert.equal(handed.hostState, 'stopping');
  const stopIntent = hostIntent(h.store, handed);
  assert.equal(stopIntent.action, 'stop');
  assert.equal(stopIntent.sessionId, handoffIntent.sessionId);
  assert.equal(stopIntent.version, handoffActive.version);
  assert.equal(stopIntent.ownerId, ALICE.id);
  assert.deepEqual(stopIntent.permissions, VIEW_ONLY);
  const handoffAuditAfter = h.store.audit(handoffActive.id);
  assert.equal(handoffAuditAfter.length, handoffAudit.length + 1);
  assert.equal(handoffAuditAfter.at(-1).action, 'handoff');

  const closed = close(h.store, ALICE, closeActive);
  assert.equal(closed.state, 'closed');
  assert.equal(closed.hostState, 'stopping');
  const closeStopIntent = hostIntent(h.store, closed);
  assert.equal(closeStopIntent.action, 'stop');
  assert.equal(closeStopIntent.sessionId, closeIntent.sessionId);
  assert.equal(closeStopIntent.version, closeActive.version);
  assert.equal(closeStopIntent.ownerId, ALICE.id);

  const handedStopped = h.store.confirmHost(hostReceipt(h.store, handoffActive, 'stopped'));
  assert.equal(handedStopped.hostState, 'stopped');
  assert.equal(handedStopped.state, 'assigned');
  assert.equal(handedStopped.ownerId, BOB.id);
  assert.equal(handedStopped.version, handed.version);
  const closedStopped = h.store.confirmHost(hostReceipt(h.store, closeActive, 'stopped'));
  assert.equal(closedStopped.hostState, 'stopped');
  assert.equal(closedStopped.state, 'closed');
  assert.equal(closedStopped.version, closed.version);
});

test('invitation verification reports active only to the issuing adviser and never leaks identifiers', (t) => {
  const h = createHarness(t);
  const invitation = h.store.advisor(ALICE, { action: 'invite' });
  assert.equal(typeof invitation.invitationId, 'string');
  assert.equal(UUID_V4_RE.test(invitation.invitationId), true, 'invitation ids are canonical random UUID v4 values');
  assert.equal(/^\d{6}$/.test(invitation.agentCode), true, 'invitation codes have six digits');
  assert.equal(invitation.invitationId !== invitation.agentCode, true, 'invitation id differs from invitation code');
  assert.ok(Number.isInteger(invitation.expiresAt));
  assert.ok(invitation.expiresAt > h.clock.now());

  const list = (actor, extra = {}) => h.store.advisor(actor, { action: 'list', ...extra });
  const baseline = list(ALICE);
  assert.equal(
    Object.hasOwn(baseline, 'invitationActive'),
    false,
    'omitting the flag keeps the legacy list envelope',
  );
  assert.equal(Object.hasOwn(baseline, 'invitationId'), false);

  const active = list(ALICE, { invitationId: invitation.invitationId });
  assert.equal(active.invitationActive, true);
  assert.equal(Object.hasOwn(active, 'invitationId'), false, 'list must not echo the invitation id');
  assert.equal(list(ALICE, { invitationId: invitation.invitationId }).invitationActive, true, 'verification is read-only');

  const bobActive = list(BOB, { invitationId: invitation.invitationId });
  assert.equal(bobActive.invitationActive, false, 'other staff never receive invitation state');
  assert.equal(Object.hasOwn(bobActive, 'invitationId'), false);
  assert.equal(
    list(ALICE, { invitationId: randomUUID() }).invitationActive,
    false,
    'missing invitations read as inactive',
  );

  const firstKey = randomUUID();
  const assigned = createTicket(h.store, firstKey, { topic: 'peach', agentCode: invitation.agentCode });
  assertValidTicket(assigned, { key: firstKey });
  assert.equal(assigned.state, 'assigned');
  assert.equal(assigned.ownerId, ALICE.id);
  assert.deepEqual(assigned.permissions, NO_GRANTS, 'an invitation grants no permissions');
  const plainAfterConsume = list(ALICE);
  assert.equal(Object.hasOwn(plainAfterConsume, 'invitationActive'), false);
  assert.equal(
    list(ALICE, { invitationId: invitation.invitationId }).invitationActive,
    false,
    'consumed invitations read as inactive even after a successful list',
  );
  assert.equal(list(BOB, { invitationId: invitation.invitationId }).invitationActive, false);
  assert.equal(list(ALICE, { invitationId: randomUUID() }).invitationActive, false);
  assert.equal(
    customerTicket(h.store, { action: 'status', key: firstKey }).version,
    assigned.version,
    'verification must not mutate the assigned ticket',
  );

  h.clock.advance(MINUTE);
  const second = h.store.advisor(ALICE, { action: 'invite' });
  const third = h.store.advisor(BOB, { action: 'invite' });
  assert.equal(second.expiresAt, third.expiresAt, 'simultaneous invitations share an issuance time');
  assert.equal(UUID_V4_RE.test(second.invitationId), true, 'second invitation id is a canonical UUID v4');
  assert.equal(UUID_V4_RE.test(third.invitationId), true, 'third invitation id is a canonical UUID v4');
  assert.equal(second.invitationId !== third.invitationId, true, 'simultaneous invitations have distinct ids');
  assert.equal(invitation.invitationId !== second.invitationId, true, 'second invitation id differs from the first');
  assert.equal(invitation.invitationId !== third.invitationId, true, 'third invitation id differs from the first');
  assert.equal(list(ALICE, { invitationId: second.invitationId }).invitationActive, true);
  assert.equal(list(BOB, { invitationId: third.invitationId }).invitationActive, true);
  assert.equal(
    list(ALICE, { invitationId: third.invitationId }).invitationActive,
    false,
    "another adviser's invitation is not visible",
  );
  assert.equal(list(BOB, { invitationId: second.invitationId }).invitationActive, false);
  assert.equal(list(ALICE, { invitationId: invitation.invitationId }).invitationActive, false);

  const secondKey = randomUUID();
  const secondAssigned = createTicket(h.store, secondKey, { topic: 'banana', agentCode: second.agentCode });
  assert.equal(secondAssigned.state, 'assigned');
  assert.equal(secondAssigned.ownerId, ALICE.id);
  assert.deepEqual(secondAssigned.permissions, NO_GRANTS);
  assert.equal(list(ALICE, { invitationId: second.invitationId }).invitationActive, false);
  assert.equal(
    list(BOB, { invitationId: third.invitationId }).invitationActive,
    true,
    'simultaneous invitations are disambiguated',
  );
  list(ALICE);
  assert.equal(list(ALICE, { invitationId: second.invitationId }).invitationActive, false);

  const views = [
    baseline,
    active,
    list(ALICE),
    list(ALICE, { invitationId: invitation.invitationId }),
    list(ALICE, { invitationId: second.invitationId }),
    list(BOB, { invitationId: third.invitationId }),
  ];
  for (const view of views) {
    assert.equal(containsIdentifier(view, invitation.invitationId), false);
    assert.equal(containsIdentifier(view, second.invitationId), false);
    assert.equal(containsIdentifier(view, third.invitationId), false);
    for (const source of [invitation, second, third]) {
      assert.equal(
        containsIdentifier(view, source.agentCode, { skipUuids: true }),
        false,
        'list must never contain an invitation code',
      );
    }
    for (const item of view.items) {
      assert.equal(Object.hasOwn(item, 'invitationId'), false);
      assert.equal(Object.hasOwn(item, 'agentCode'), false);
      assert.equal(Object.hasOwn(item, 'invitationActive'), false);
    }
  }

  h.clock.advance(third.expiresAt - h.clock.now() + 1);
  const expired = list(BOB, { invitationId: third.invitationId });
  assert.equal(expired.invitationActive, false, 'expired invitations read as inactive');
  assert.equal(list(ALICE, { invitationId: second.invitationId }).invitationActive, false);
  assert.equal(list(ALICE, { invitationId: invitation.invitationId }).invitationActive, false);
  assert.equal(containsIdentifier(expired, third.invitationId), false);
  assert.equal(containsIdentifier(expired, third.agentCode, { skipUuids: true }), false);
});

test('pre-upgrade invitation schema upgrades idempotently across reopens and preserves legacy rows', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'rete-ticket-upgrade-'));
  const filename = join(dir, 'tickets.sqlite');
  let store = null;
  t.after(() => {
    try {
      store?.close();
    } catch {
      // Cleanup only.
    }
    rmSync(dir, { recursive: true, force: true });
  });

  const legacyCode = '654321';
  const legacyExpiresAt = START + 10 * MINUTE;
  const legacy = new DatabaseSync(filename);
  legacy.exec(`
    CREATE TABLE support_invitations (
      site TEXT NOT NULL,
      code TEXT NOT NULL,
      adviser_id TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL,
      PRIMARY KEY (site, code)
    );
  `);
  legacy
    .prepare(
      'INSERT INTO support_invitations (site, code, adviser_id, created_at, expires_at) VALUES (?, ?, ?, ?, ?)',
    )
    .run(SITE, legacyCode, ALICE.id, START, legacyExpiresAt);
  legacy.close();

  const options = {
    filename,
    site: SITE,
    now: () => START,
    members: [ALICE, BOB],
  };

  store = openTicketStore(options);
  const firstInvite = store.advisor(ALICE, { action: 'invite' });
  assert.equal(
    store.advisor(ALICE, { action: 'list', invitationId: firstInvite.invitationId }).invitationActive,
    true,
    'new invitation is active after the first upgrade open',
  );
  store.close();

  store = openTicketStore(options);
  assert.equal(
    store.advisor(ALICE, { action: 'list', invitationId: firstInvite.invitationId }).invitationActive,
    true,
    'existing invitation remains active after reopening the upgraded store',
  );
  const secondInvite = store.advisor(BOB, { action: 'invite' });
  assert.equal(
    store.advisor(BOB, { action: 'list', invitationId: secondInvite.invitationId }).invitationActive,
    true,
    'new invitation is active after reopening the upgraded store',
  );
  store.close();
  store = null;

  const verify = new DatabaseSync(filename);
  const columns = verify
    .prepare('PRAGMA table_info(support_invitations)')
    .all()
    .map((column) => column.name);
  assert.equal(
    columns.filter((name) => name === 'invitation_id').length === 1,
    true,
    'invitation id column exists exactly once after two upgrade opens',
  );
  const indexes = verify
    .prepare('PRAGMA index_list(support_invitations)')
    .all()
    .filter((index) => index.name === 'idx_support_invitations_site_invitation');
  assert.equal(indexes.length === 1, true, 'invitation id index exists exactly once');
  const indexColumns = verify
    .prepare('PRAGMA index_info(idx_support_invitations_site_invitation)')
    .all()
    .map((column) => column.name);
  assert.equal(
    indexColumns.includes('invitation_id'),
    true,
    'invitation id index covers the invitation id column',
  );
  const legacyRow = verify
    .prepare(
      `SELECT COUNT(*) AS count FROM support_invitations
        WHERE site = ? AND code = ? AND adviser_id = ? AND expires_at = ? AND invitation_id IS NULL`,
    )
    .get(SITE, legacyCode, ALICE.id, legacyExpiresAt);
  assert.equal(
    Number(legacyRow.count) === 1,
    true,
    'legacy invitation row is preserved with a null invitation id',
  );
  verify.close();
});

test('staff operations revalidate caller eligibility inside the transaction after maintenance', (t) => {
  const invitationCount = (filename) => {
    const db = new DatabaseSync(filename);
    try {
      const row = db
        .prepare(
          'SELECT COUNT(*) AS count FROM support_invitations WHERE site = ? AND adviser_id = ?',
        )
        .get(SITE, ALICE.id);
      return Number(row.count);
    } finally {
      db.close();
    }
  };

  for (const verdict of ['ineligible', 'unknown']) {
    for (const operation of ['invite', 'list', 'list-invitation']) {
      let mode = 'eligible';
      let aliceChecks = 0;
      const h = createHarness(t, {
        isStaffEligible: (id) => {
          assert.equal(typeof id, 'string', 'eligibility hook receives a staff id');
          if (id !== ALICE.id || mode === 'eligible') return true;
          aliceChecks += 1;
          if (aliceChecks === 1) return true;
          if (verdict === 'ineligible') return false;
          throw new Error('registry unavailable');
        },
      });

      // Maintain one active invitation so maintenance checks the actor and
      // primes the per-call eligibility cache before the actual operation.
      const invitation = h.store.advisor(ALICE, { action: 'invite' });
      assert.equal(typeof invitation.invitationId, 'string', 'setup issues an active invitation');
      assert.equal(typeof invitation.agentCode, 'string', 'setup issues an invitation code');

      mode = verdict;
      aliceChecks = 0;
      const body = operation === 'invite'
        ? { action: 'invite' }
        : operation === 'list'
          ? { action: 'list' }
          : { action: 'list', invitationId: invitation.invitationId };
      const expected = verdict === 'ineligible'
        ? { status: 403, code: 'forbidden' }
        : { status: 409, code: 'conflict' };

      assert.throws(
        () => h.store.advisor(ALICE, body),
        (error) => {
          assert.equal(error.status, expected.status);
          assert.equal(error.code, expected.code);
          return true;
        },
      );
      assert.equal(
        aliceChecks >= 2,
        true,
        'caller eligibility is revalidated inside the advisor transaction',
      );

      h.store.close();
      assert.equal(
        invitationCount(h.filename) === 1,
        true,
        'the rejected operation must not create another invitation',
      );
    }
  }
});

function transitionEligibility(targetId) {
  let mode = 'eligible';
  let checks = 0;
  return {
    isStaffEligible(id) {
      if (id !== targetId || mode === 'eligible') return true;
      checks += 1;
      if (checks === 1) return true;
      if (mode === 'ineligible') return false;
      throw new Error('registry unavailable');
    },
    arm(verdict) {
      mode = verdict;
      checks = 0;
    },
    restore() {
      mode = 'eligible';
      checks = 0;
    },
    get checks() {
      return checks;
    },
  };
}

test('customer invitation consumption revalidates the issuer inside the create transaction', (t) => {
  for (const verdict of ['ineligible', 'unknown']) {
    const gate = transitionEligibility(ALICE.id);
    const h = createHarness(t, { isStaffEligible: gate.isStaffEligible });
    const invitation = h.store.advisor(ALICE, { action: 'invite' });
    const key = randomUUID();

    gate.arm(verdict);
    const error = expectFailure(() =>
      h.store.customer({
        action: 'create',
        key,
        topic: 'apple',
        agentCode: invitation.agentCode,
      }),
    );
    assert.equal(
      error.status === (verdict === 'ineligible' ? 400 : 409),
      true,
      'the create transaction refuses an issuer whose eligibility changed after maintenance',
    );
    assert.equal(
      gate.checks >= 2,
      true,
      'issuer eligibility is rechecked inside the create transaction',
    );
    gate.restore();
    expectFailure(() => h.store.customer({ action: 'status', key }));

    if (verdict === 'unknown') {
      const assigned = createTicket(h.store, key, {
        topic: 'apple',
        agentCode: invitation.agentCode,
      });
      assert.equal(assigned.state === 'assigned', true, 'unknown eligibility preserves the invitation');
      assert.equal(
        assigned.ownerId === ALICE.id,
        true,
        'restored eligibility autoassigns the preserved invitation',
      );
    } else {
      const freshInvitation = h.store.advisor(ALICE, { action: 'invite' });
      const assigned = createTicket(h.store, key, {
        topic: 'apple',
        agentCode: freshInvitation.agentCode,
      });
      assert.equal(
        assigned.state === 'assigned',
        true,
        'a fresh invitation autoassigns after eligibility is restored',
      );
      assert.equal(assigned.ownerId === ALICE.id, true, 'restored eligibility binds the owner');
    }
  }
});

test('confirmedSession returns null when the read transaction sees ineligible or unknown eligibility', (t) => {
  const gate = transitionEligibility(ALICE.id);
  const h = createHarness(t, {
    requireConsentVersion: true,
    isStaffEligible: gate.isStaffEligible,
  });
  const key = randomUUID();
  const claimed = claim(h.store, ALICE, createTicket(h.store, key));
  const issued = issueStrict(h.store, key, claimed, VIEW_ONLY);
  const active = start(h.store, ALICE, issued);
  const startIntent = hostIntent(h.store, active);
  const connected = h.store.confirmHost(hostReceipt(h.store, active, 'connected'));
  assert.equal(connected.hostState === 'connected', true, 'setup establishes a connected session');

  for (const verdict of ['ineligible', 'unknown']) {
    gate.arm(verdict);
    const confirmed = h.store.confirmedSession(ALICE, active.id, active.version);
    assert.equal(
      confirmed === null,
      true,
      'confirmedSession requires current positive eligibility in its read transaction',
    );
    assert.equal(
      gate.checks >= 2,
      true,
      'confirmedSession rechecks eligibility after maintenance',
    );
    gate.restore();
    const recovered = h.store.confirmedSession(ALICE, active.id, active.version);
    assert.equal(
      recovered === startIntent.sessionId,
      true,
      'restored eligibility confirms the original session',
    );
    const status = customerTicket(h.store, { action: 'status', key });
    assert.equal(status.state === 'active', true, 'ticket stays active through the refused read');
    assert.equal(status.hostState === 'connected', true, 'host state is unchanged by the refused read');
    assert.equal(status.ownerId === ALICE.id, true, 'ownership is unchanged by the refused read');
    assert.equal(status.version === active.version, true, 'version is unchanged by the refused read');
  }
});

test('hostIntent revalidates eligibility in its read transaction and preserves stop-intent semantics', (t) => {
  const gate = transitionEligibility(ALICE.id);
  const h = createHarness(t, {
    requireConsentVersion: true,
    isStaffEligible: gate.isStaffEligible,
  });

  const startingKey = randomUUID();
  const startingClaimed = claim(h.store, ALICE, createTicket(h.store, startingKey));
  const startingIssued = issueStrict(h.store, startingKey, startingClaimed, VIEW_ONLY);
  const startingActive = start(h.store, ALICE, startingIssued);
  const startIntent = hostIntent(h.store, startingActive);

  gate.arm('ineligible');
  const ineligibleIntent = h.store.hostIntent(startingActive.id);
  assert.equal(
    ineligibleIntent !== null && ineligibleIntent.action === 'stop',
    true,
    'an ineligible owner of a starting session receives a stop intent, never a start',
  );
  assert.equal(gate.checks >= 2, true, 'hostIntent rechecks the owner inside the read transaction');
  assert.equal(
    ineligibleIntent.sessionId === startIntent.sessionId,
    true,
    'the stop intent keeps the original session',
  );
  assert.equal(
    ineligibleIntent.version === startIntent.version,
    true,
    'the stop intent keeps the original version',
  );
  assert.equal(
    ineligibleIntent.ownerId === startIntent.ownerId,
    true,
    'the stop intent keeps the original owner',
  );
  assert.equal(
    ineligibleIntent.deadline === startIntent.deadline,
    true,
    'the stop intent keeps the original deadline',
  );
  assert.equal(
    JSON.stringify(ineligibleIntent.permissions) === JSON.stringify(startIntent.permissions),
    true,
    'the stop intent keeps the original permissions',
  );
  gate.restore();
  const stillStarting = customerTicket(h.store, { action: 'status', key: startingKey });
  assert.equal(stillStarting.state === 'active', true, 'maintenance saw an eligible owner and did not offboard');
  assert.equal(stillStarting.hostState === 'starting', true, 'maintenance kept the starting host state');
  assert.equal(stillStarting.ownerId === ALICE.id, true, 'maintenance kept ownership');
  assert.equal(stillStarting.version === startingActive.version, true, 'hostIntent is read-only');

  gate.arm('unknown');
  const unknownIntent = h.store.hostIntent(startingActive.id);
  assert.equal(unknownIntent === null, true, 'unknown eligibility never issues a start intent');
  assert.equal(gate.checks >= 2, true, 'hostIntent rechecks unknown eligibility inside the read transaction');
  gate.restore();
  const afterUnknown = customerTicket(h.store, { action: 'status', key: startingKey });
  assert.equal(afterUnknown.state === 'active', true, 'unknown eligibility is not an offboarding');
  assert.equal(afterUnknown.hostState === 'starting', true, 'unknown eligibility keeps the starting host state');
  assert.equal(afterUnknown.version === startingActive.version, true, 'unknown eligibility does not mutate the ticket');

  const connectedKey = randomUUID();
  const connectedClaimed = claim(h.store, ALICE, createTicket(h.store, connectedKey));
  const connectedIssued = issueStrict(h.store, connectedKey, connectedClaimed, VIEW_ONLY);
  const connectedActive = start(h.store, ALICE, connectedIssued);
  const connectedIntent = hostIntent(h.store, connectedActive);
  const connected = h.store.confirmHost(hostReceipt(h.store, connectedActive, 'connected'));
  assert.equal(connected.hostState === 'connected', true, 'setup establishes a connected session');

  gate.arm('ineligible');
  const connectedIneligible = h.store.hostIntent(connectedActive.id);
  assert.equal(
    connectedIneligible !== null && connectedIneligible.action === 'stop',
    true,
    'a connected session with an ineligible owner yields a stop intent',
  );
  assert.equal(
    gate.checks >= 2,
    true,
    'connected hostIntent rechecks the owner inside the read transaction',
  );
  assert.equal(
    connectedIneligible.sessionId === connectedIntent.sessionId,
    true,
    'the connected stop intent keeps the original session',
  );
  gate.restore();
  const connectedAfterIneligible = customerTicket(h.store, { action: 'status', key: connectedKey });
  assert.equal(
    connectedAfterIneligible.hostState === 'connected',
    true,
    'maintenance keeps a connected session intact',
  );
  assert.equal(connectedAfterIneligible.ownerId === ALICE.id, true, 'maintenance keeps the connected owner');

  gate.arm('unknown');
  const connectedUnknown = h.store.hostIntent(connectedActive.id);
  assert.equal(
    connectedUnknown === null,
    true,
    'unknown eligibility keeps a healthy connected session without host action',
  );
  assert.equal(
    gate.checks >= 2,
    true,
    'connected hostIntent rechecks unknown eligibility inside the read transaction',
  );
  gate.restore();
  const connectedAfterUnknown = customerTicket(h.store, { action: 'status', key: connectedKey });
  assert.equal(connectedAfterUnknown.hostState === 'connected', true, 'unknown eligibility keeps the connected session');
  assert.equal(connectedAfterUnknown.version === connectedActive.version, true, 'connected hostIntent is read-only');

  const stoppingKey = randomUUID();
  const stoppingClaimed = claim(h.store, ALICE, createTicket(h.store, stoppingKey));
  const stoppingIssued = issueStrict(h.store, stoppingKey, stoppingClaimed, VIEW_ONLY);
  const stoppingActive = start(h.store, ALICE, stoppingIssued);
  const stoppingIntent = hostIntent(h.store, stoppingActive);
  const revoked = revoke(h.store, stoppingKey, stoppingActive);
  assert.equal(revoked.hostState === 'stopping', true, 'setup establishes a stopping session');

  for (const verdict of ['ineligible', 'unknown']) {
    gate.arm(verdict);
    const stopIntent = h.store.hostIntent(stoppingActive.id);
    assert.equal(
      stopIntent !== null && stopIntent.action === 'stop',
      true,
      'a stopping session always yields a stop intent',
    );
    assert.equal(
      stopIntent.sessionId === stoppingIntent.sessionId,
      true,
      'the stop intent keeps the original stopping session',
    );
    assert.equal(
      stopIntent.version === stoppingIntent.version,
      true,
      'the stop intent keeps the original stopping version',
    );
    assert.equal(
      stopIntent.ownerId === stoppingIntent.ownerId,
      true,
      'the stop intent keeps the original stopping owner',
    );
    assert.equal(
      JSON.stringify(stopIntent.permissions) === JSON.stringify(stoppingIntent.permissions),
      true,
      'the stop intent keeps the original stopping permissions',
    );
    gate.restore();
    const status = customerTicket(h.store, { action: 'status', key: stoppingKey });
    assert.equal(status.hostState === 'stopping', true, 'stopping evidence survives eligibility outages');
    assert.equal(status.state === 'assigned', true, 'stopping evidence does not revive active state');
    assert.equal(status.ownerId === ALICE.id, true, 'maintenance saw an eligible owner and kept ownership');
    assert.equal(status.version === revoked.version, true, 'hostIntent does not change the ticket version');
  }
});

test('confirmHost rejects connected receipts when eligibility changes after maintenance', (t) => {
  const gate = transitionEligibility(ALICE.id);
  const h = createHarness(t, {
    requireConsentVersion: true,
    isStaffEligible: gate.isStaffEligible,
  });
  const key = randomUUID();
  const claimed = claim(h.store, ALICE, createTicket(h.store, key));
  const issued = issueStrict(h.store, key, claimed, VIEW_ONLY);
  const active = start(h.store, ALICE, issued);
  const startIntent = hostIntent(h.store, active);
  const connectedReceipt = {
    id: active.id,
    version: startIntent.version,
    ownerId: startIntent.ownerId,
    sessionId: startIntent.sessionId,
    outcome: 'connected',
    permissions: startIntent.permissions,
  };

  for (const verdict of ['ineligible', 'unknown']) {
    gate.arm(verdict);
    const error = expectFailure(() => h.store.confirmHost({ ...connectedReceipt }));
    assert.equal(
      error.status === 409,
      true,
      'confirmHost refuses a connected receipt without current eligibility',
    );
    assert.equal(error.code === 'conflict', true, 'the connected receipt refusal is a conflict');
    assert.equal(
      gate.checks >= 2,
      true,
      'confirmHost rechecks owner eligibility inside the transaction',
    );
    gate.restore();
    const unchanged = customerTicket(h.store, { action: 'status', key });
    assert.equal(
      unchanged.hostState === 'starting',
      true,
      'a refused connected receipt does not advance host state',
    );
    assert.equal(unchanged.version === active.version, true, 'a refused receipt does not change the version');
    assert.equal(unchanged.state === 'active', true, 'ticket remains active after the refusal');
    assert.equal(unchanged.ownerId === ALICE.id, true, 'owner remains bound after the refusal');
    assert.equal(
      h.store.audit(active.id).some((row) => row.action === 'host_connected') === false,
      true,
      'a refused connected receipt is not audited as connected',
    );
  }

  gate.restore();
  const connected = h.store.confirmHost({ ...connectedReceipt });
  assert.equal(
    connected.hostState === 'connected',
    true,
    'the exact receipt is accepted once eligibility is restored',
  );
  assert.equal(connected.version === active.version, true, 'confirmation preserves ticket version');
  assert.equal(
    h.store.confirmedSession(ALICE, active.id, active.version) === startIntent.sessionId,
    true,
    'restored confirmation binds the original session',
  );
});

test('failed ineligible invitation consumption rejects all outstanding invitations from that adviser', (t) => {
  const gate = transitionEligibility(ALICE.id);
  const h = createHarness(t, { isStaffEligible: gate.isStaffEligible });
  const first = h.store.advisor(ALICE, { action: 'invite' });
  const second = h.store.advisor(ALICE, { action: 'invite' });
  const unrelated = h.store.advisor(BOB, { action: 'invite' });

  gate.arm('ineligible');
  const error = expectFailure(() =>
    createTicket(h.store, randomUUID(), { topic: 'apple', agentCode: first.agentCode }),
  );
  assert.equal(error.status === 400, true, 'ineligible invitation consumption keeps the existing refusal');
  assert.equal(gate.checks >= 2, true, 'issuer eligibility is rechecked inside the create transaction');
  gate.restore();

  expectFailure(() =>
    createTicket(h.store, randomUUID(), { topic: 'apple', agentCode: first.agentCode }),
  );
  expectFailure(() =>
    createTicket(h.store, randomUUID(), { topic: 'apple', agentCode: second.agentCode }),
  );
  const assigned = createTicket(h.store, randomUUID(), {
    topic: 'apple',
    agentCode: unrelated.agentCode,
  });
  assert.equal(assigned.ownerId === BOB.id, true, "an unrelated adviser's invitation remains valid");
  assert.equal(assigned.state === 'assigned', true, "an unrelated adviser's invitation still auto-assigns");
});

test('unknown eligibility during invitation consumption leaves every outstanding invitation usable', (t) => {
  const gate = transitionEligibility(ALICE.id);
  const h = createHarness(t, { isStaffEligible: gate.isStaffEligible });
  const first = h.store.advisor(ALICE, { action: 'invite' });
  const second = h.store.advisor(ALICE, { action: 'invite' });

  gate.arm('unknown');
  expectFailure(() =>
    createTicket(h.store, randomUUID(), { topic: 'banana', agentCode: first.agentCode }),
  );
  assert.equal(gate.checks >= 2, true, 'issuer eligibility is rechecked inside the create transaction');
  gate.restore();

  const firstAssigned = createTicket(h.store, randomUUID(), {
    topic: 'banana',
    agentCode: first.agentCode,
  });
  assert.equal(firstAssigned.ownerId === ALICE.id, true, 'unknown eligibility preserves the refused invitation');
  assert.equal(firstAssigned.state === 'assigned', true, 'the preserved invitation still auto-assigns');
  const secondAssigned = createTicket(h.store, randomUUID(), {
    topic: 'banana',
    agentCode: second.agentCode,
  });
  assert.equal(secondAssigned.ownerId === ALICE.id, true, 'other outstanding invitations survive unknown eligibility');
  assert.equal(secondAssigned.state === 'assigned', true, 'other outstanding invitations remain usable');
});
