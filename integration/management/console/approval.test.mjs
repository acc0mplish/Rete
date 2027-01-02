import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { approval } from './approval.mjs';
import * as connection from './connections.mjs';

const NOW = 1_700_000_000_000;
const ORG = 'org-1';
const ISSUER = 'https://issuer.example.test';
const ENV_NAMES = [
  'RETE_CONSOLE_MFA_ENROLL_URL',
  'RETE_CONSOLE_MFA_RECOVERY_URL',
  'RETE_CONSOLE_VAULT_URL',
];
const SAVED_ENV = new Map(ENV_NAMES.map(name => [name, process.env[name]]));

after(() => {
  for (const [name, value] of SAVED_ENV) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
});

function restoreEnv() {
  for (const [name, value] of SAVED_ENV) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
}

const MEMBERS = [
  { id: 'owner-1', issuer: ISSUER, subject: 'sub-owner', label: 'Owner One' },
  { id: 'approver-1', issuer: ISSUER, subject: 'sub-approver', label: 'Approver One' },
  { id: 'other-1', issuer: ISSUER, subject: 'sub-other', name: 'Other Admin' },
];

function actorKeyFor(member) {
  return createHash('sha256')
    .update(JSON.stringify([member.id, member.issuer, member.subject]))
    .digest('hex');
}

function ownerKey() {
  return actorKeyFor(MEMBERS[0]);
}

function approverKey() {
  return actorKeyFor(MEMBERS[1]);
}

function errorWith(status, code) {
  return error => Boolean(error) && error.status === status && error.code === code;
}

function denied() {
  const error = new Error('forbidden');
  error.status = 403;
  error.code = 'forbidden';
  return error;
}

function makeDevices() {
  return new Map([
    ['dev-1', {
      id: 'dev-1', name: 'Lobby Mac', site: 'HQ', binding: 'binding-1', generation: 1,
      sequence: 1, hasReport: true, suspended: false,
    }],
    ['dev-2', {
      id: 'dev-2', name: 'Studio PC', site: 'HQ', binding: 'binding-2', generation: 1,
      sequence: 1, hasReport: true, suspended: false,
    }],
    ['dev-suspended', {
      id: 'dev-suspended', name: 'Old Box', site: 'HQ', binding: 'binding-s', generation: 1,
      sequence: 1, hasReport: true, suspended: true,
    }],
    ['dev-nodetail', {
      id: 'dev-nodetail', name: 'Unnamed', site: 'HQ', binding: 'binding-n', generation: 1,
      sequence: 1, hasReport: true, suspended: false, detailThrows: true,
    }],
  ]);
}

function harness(options = {}) {
  const db = new DatabaseSync(':memory:');
  const devices = makeDevices();
  const auditEvents = [];
  const registry = {
    consoleDevice(member, id) {
      const found = devices.get(id);
      if (!found || found.id === 'dev-hidden') throw denied();
      return { ...found };
    },
    detail(member, id) {
      const found = devices.get(id);
      if (!found || found.detailThrows) throw new Error('detail unavailable');
      return {
        device: { name: found.name, group: 'Ops', extra: 'top-secret' },
        member: { id: member.id, subject: 'identity-secret' },
      };
    },
  };
  const h = { db, devices, registry, auditEvents, seq: 0 };

  h.ctx = (memberId, options = {}) => {
    const now = options.now ?? NOW;
    const admin = options.admin === undefined ? true : options.admin;
    const stepUp = Object.hasOwn(options, 'stepUp')
      ? options.stepUp
      : { verified: true, expiresAt: now + 60_000 };
    const member = MEMBERS.find(item => item.id === memberId) ?? {
      id: memberId, issuer: ISSUER, subject: `sub-${memberId}`,
    };
    return {
      db,
      member: { id: member.id, issuer: member.issuer, subject: member.subject },
      session: {},
      registry,
      config: { organization: { id: ORG, label: 'Org' }, members: MEMBERS },
      actorKey: actorKeyFor(member),
      now,
      admin,
      stepUp,
      audit(event, target, summary) {
        auditEvents.push({ event, target, summary });
      },
      requireAdmin() {
        if (!admin) throw denied();
      },
    };
  };

  h.insert = (overrides = {}) => {
    h.seq += 1;
    const row = {
      organization_id: ORG,
      request_id: `req-${String(h.seq).padStart(3, '0')}`,
      device_id: 'dev-1',
      binding: 'binding-1',
      generation: 1,
      mode: 'desktop',
      client: 'web',
      operator_key: ownerKey(),
      session_revision_hash: 'a'.repeat(64),
      state: 'pending',
      consent_state: 'none',
      approval_state: 'pending',
      approver_key: null,
      issued_at: NOW - 1000,
      expires_at: NOW + 120_000,
      updated_at: NOW - 1000,
      consent_at: null,
      consent_sequence: null,
      consent_policy_version: null,
      consent_binding: null,
      consent_generation: null,
      approval_at: null,
      opened_at: null,
      opened_by_key: null,
      ended_at: null,
      reason: null,
      ...overrides,
    };
    const columns = Object.keys(row);
    db.prepare(`
      INSERT INTO console_connection_request (${columns.join(', ')})
      VALUES (${columns.map(() => '?').join(', ')})
    `).run(...columns.map(column => row[column]));
    return row;
  };

  h.read = requestId => db.prepare(`
    SELECT * FROM console_connection_request
    WHERE organization_id = ? AND request_id = ?
  `).get(ORG, requestId);

  if (options.seeded !== false) connection.pendingConnections(h.ctx('owner-1'));
  return h;
}

const ITEM_KEYS = [
  'requestId', 'id', 'generation', 'mode', 'client', 'state', 'consent', 'approval',
  'issuedAt', 'expiresAt', 'reason', 'requester', 'own', 'target', 'canDecide', 'canReject',
  'canRevoke',
].sort();

test('approval.list returns verified scoped queue with safe metadata only', () => {
  const h = harness();
  try {
    const own = h.insert({
      request_id: 'req-own',
      device_id: 'dev-1',
      issued_at: NOW - 2000,
    });
    const other = h.insert({
      request_id: 'req-other',
      device_id: 'dev-2',
      binding: 'binding-2',
      operator_key: approverKey(),
    });
    h.insert({ organization_id: 'org-2', request_id: 'req-org2' });
    process.env.RETE_CONSOLE_MFA_ENROLL_URL = 'https://mfa.example.test/enroll';
    process.env.RETE_CONSOLE_MFA_RECOVERY_URL = 'https://mfa.example.test/recovery';
    process.env.RETE_CONSOLE_VAULT_URL = 'https://vault.example.test/ui';

    const result = approval(h.ctx('owner-1'), 'approval.list', {});
    assert.deepEqual(
      Object.keys(result).sort(),
      ['verified', 'expiresAt', 'now', 'items', 'history', 'enrollUrl',
        'recoveryUrl', 'vaultUrl'].sort(),
    );
    assert.equal(result.verified, true);
    assert.equal(result.expiresAt, NOW + 60_000);
    assert.equal(result.now, NOW);
    assert.equal(result.enrollUrl, 'https://mfa.example.test/enroll');
    assert.equal(result.recoveryUrl, 'https://mfa.example.test/recovery');
    assert.equal(result.vaultUrl, 'https://vault.example.test/ui');
    assert.equal(result.history.length, 0);
    assert.deepEqual(result.items.map(item => item.requestId), ['req-own', 'req-other']);

    for (const item of result.items) {
      assert.deepEqual(Object.keys(item).sort(), ITEM_KEYS);
    }
    const [ownItem, otherItem] = result.items;
    assert.equal(ownItem.own, true);
    assert.equal(ownItem.requester, 'Owner One');
    assert.equal(ownItem.target, 'Lobby Mac');
    assert.equal(ownItem.canDecide, false);
    assert.equal(ownItem.canReject, false);
    assert.equal(ownItem.canRevoke, false);
    assert.equal(otherItem.own, false);
    assert.equal(otherItem.requester, 'Approver One');
    assert.equal(otherItem.target, 'Studio PC');
    assert.equal(otherItem.canDecide, true);
    assert.equal(otherItem.canReject, true);
    assert.equal(otherItem.canRevoke, false);
    assert.equal(ownItem.requestId, own.request_id);
    assert.equal(otherItem.requestId, other.request_id);

    const text = JSON.stringify(result);
    assert.equal(text.includes(ownerKey()), false);
    assert.equal(text.includes(approverKey()), false);
    assert.equal(text.includes('a'.repeat(64)), false);
    assert.equal(text.includes('top-secret'), false);
    assert.equal(text.includes('identity-secret'), false);
    assert.equal(text.includes('sub-owner'), false);
    assert.equal(text.includes('owner-1'), false);
    assert.equal(text.includes('req-org2'), false);
  } finally {
    restoreEnv();
  }
});

test('approval.list allows unverified reads with own flags and minimal queue', () => {
  const h = harness();
  h.insert({ request_id: 'req-own' });
  h.insert({ request_id: 'req-other', operator_key: approverKey() });

  const unverified = approval(h.ctx('owner-1', { stepUp: undefined }), 'approval.list', {});
  assert.equal(unverified.verified, false);
  assert.equal(unverified.expiresAt, null);
  assert.equal(unverified.items.length, 2);
  const ownItem = unverified.items.find(item => item.requestId === 'req-own');
  const otherItem = unverified.items.find(item => item.requestId === 'req-other');
  assert.ok(ownItem);
  assert.ok(otherItem);
  assert.equal(ownItem.own, true);
  assert.equal(ownItem.canDecide, false);
  assert.equal(ownItem.canReject, false);
  assert.equal(otherItem.own, false);
  assert.equal(otherItem.canDecide, true);
  assert.equal(otherItem.canReject, true);

  const expired = approval(h.ctx('owner-1', {
    stepUp: { verified: true, expiresAt: NOW },
  }), 'approval.list', {});
  assert.equal(expired.verified, false);
  assert.equal(expired.expiresAt, NOW);
});

test('approval.provider links require trusted independent https urls', () => {
  const h = harness();
  const ctx = h.ctx('owner-1');
  try {
    process.env.RETE_CONSOLE_MFA_ENROLL_URL = 'https://mfa.example.test/enroll';
    delete process.env.RETE_CONSOLE_MFA_RECOVERY_URL;
    delete process.env.RETE_CONSOLE_VAULT_URL;
    const independent = approval(ctx, 'approval.list', {});
    assert.equal(independent.enrollUrl, 'https://mfa.example.test/enroll');
    assert.equal(independent.recoveryUrl, null);
    assert.equal(independent.vaultUrl, null);

    const invalid = [
      'http://mfa.example.test/enroll',
      'https://user:pass@mfa.example.test/enroll',
      'https://user@mfa.example.test/enroll',
      'https://mfa.example.test/enroll?x=1',
      'https://mfa.example.test/enroll#fragment',
      'https://mfa.example.test/enroll?',
      'not a url',
    ];
    for (const value of invalid) {
      process.env.RETE_CONSOLE_MFA_ENROLL_URL = value;
      assert.equal(approval(ctx, 'approval.list', {}).enrollUrl, null, value);
    }
    process.env.RETE_CONSOLE_MFA_ENROLL_URL = '  https://mfa.example.test/enroll  ';
    assert.equal(
      approval(ctx, 'approval.list', {}).enrollUrl,
      'https://mfa.example.test/enroll',
    );
  } finally {
    restoreEnv();
  }
});

test('approval.decide enforces fresh mfa window boundaries', () => {
  const h = harness();
  const row = h.insert({ request_id: 'req-fresh' });
  const payload = { requestId: row.request_id, allow: true };

  const failing = [
    undefined,
    { verified: false, expiresAt: NOW + 1000 },
    { verified: true, expiresAt: NOW },
    { verified: true, expiresAt: NOW + 300_001 },
    { verified: true, expiresAt: NOW + 1000.5 },
    { verified: 'true', expiresAt: NOW + 1000 },
  ];
  for (const stepUp of failing) {
    assert.throws(
      () => approval(h.ctx('approver-1', { stepUp }), 'approval.decide', payload),
      errorWith(403, 'fresh-mfa-required'),
    );
    assert.equal(h.read(row.request_id).approval_state, 'pending');
  }

  const result = approval(h.ctx('approver-1', {
    stepUp: { verified: true, expiresAt: NOW + 300_000 },
  }), 'approval.decide', payload);
  const decided = h.read(row.request_id);
  assert.equal(decided.approval_state, 'approved');
  assert.equal(decided.state, 'pending');
  assert.equal(decided.approver_key, approverKey());
  assert.equal(result.items.length, 0);
  const history = result.history.find(item => item.requestId === row.request_id);
  assert.ok(history);
  assert.equal(history.state, 'pending');
  assert.equal(history.approval, 'approved');
  assert.equal(history.canRevoke, true);
  assert.equal(history.canDecide, false);
  assert.ok(h.auditEvents.some(event => event.event === 'connection.approved'));
});

test('approval.decide denies own requests for allow and reject, independent approver succeeds', () => {
  const h = harness();
  const allowed = h.insert({ request_id: 'req-allow' });
  const rejected = h.insert({ request_id: 'req-reject' });
  const owner = h.ctx('owner-1');

  assert.throws(
    () => approval(owner, 'approval.decide', { requestId: allowed.request_id, allow: true }),
    errorWith(403, 'forbidden'),
  );
  assert.throws(
    () => approval(owner, 'approval.decide', { requestId: rejected.request_id, allow: false }),
    errorWith(403, 'forbidden'),
  );
  assert.equal(h.read(allowed.request_id).approval_state, 'pending');
  assert.equal(h.read(rejected.request_id).approval_state, 'pending');

  const approvedList = approval(
    h.ctx('approver-1'), 'approval.decide',
    { requestId: allowed.request_id, allow: true },
  );
  const approvedItem = approvedList.history.find(item => item.requestId === allowed.request_id);
  assert.equal(approvedItem.canRevoke, true);
  assert.equal(approvedList.items.some(item => item.requestId === allowed.request_id), false);

  const ownerView = approval(owner, 'approval.list', {});
  const ownerHistory = ownerView.history.find(item => item.requestId === allowed.request_id);
  assert.equal(ownerHistory.own, true);
  assert.equal(ownerHistory.canRevoke, false);
  assert.equal(ownerHistory.requester, 'Owner One');
  assert.equal(ownerHistory.target, 'Lobby Mac');

  const otherView = approval(h.ctx('other-1'), 'approval.list', {});
  assert.equal(
    otherView.history.find(item => item.requestId === allowed.request_id).canRevoke,
    false,
  );

  const rejectedList = approval(
    h.ctx('approver-1'), 'approval.decide',
    { requestId: rejected.request_id, allow: false },
  );
  const rejectedItem = rejectedList.history.find(item => item.requestId === rejected.request_id);
  assert.equal(rejectedItem.state, 'rejected');
  assert.equal(rejectedItem.approval, 'rejected');
  assert.equal(rejectedItem.canRevoke, false);
  assert.equal(h.auditEvents.some(event => event.event === 'connection.rejected'), true);
});

test('approval.revoke requires fresh mfa and reports missing connections helper', () => {
  const h = harness();
  const row = h.insert({ request_id: 'req-revoke' });
  assert.throws(
    () => approval(h.ctx('approver-1', { stepUp: undefined }), 'approval.revoke', {
      requestId: row.request_id,
    }),
    errorWith(403, 'fresh-mfa-required'),
  );
  assert.equal(h.read(row.request_id).state, 'pending');

  if (typeof connection.revokeApproval !== 'function') {
    assert.throws(
      () => approval(h.ctx('approver-1'), 'approval.revoke', { requestId: row.request_id }),
      errorWith(503, 'unavailable'),
    );
    assert.equal(h.read(row.request_id).state, 'pending');
  }
});

test('approval history is scoped by org and current device eligibility', () => {
  const h = harness();
  const waiting = h.insert({
    request_id: 'req-waiting',
    state: 'pending',
    approval_state: 'approved',
    approver_key: approverKey(),
    approval_at: NOW - 500,
    updated_at: NOW - 500,
  });
  const opened = h.insert({
    request_id: 'req-opened',
    state: 'approved',
    approval_state: 'approved',
    approver_key: approverKey(),
    approval_at: NOW - 400,
    updated_at: NOW - 400,
    opened_at: NOW - 400,
    opened_by_key: ownerKey(),
  });
  const expired = h.insert({
    request_id: 'req-expired',
    state: 'expired',
    reason: 'expired',
    ended_at: NOW - 300,
    updated_at: NOW - 300,
  });
  h.insert({ request_id: 'req-revoked', state: 'revoked', updated_at: NOW - 200 });
  h.insert({ request_id: 'req-rejected', state: 'rejected', updated_at: NOW - 100 });
  h.insert({ request_id: 'req-cancelled', state: 'cancelled', updated_at: NOW - 50 });
  h.insert({ request_id: 'req-pending-queue', updated_at: NOW + 1 });
  h.insert({ organization_id: 'org-2', request_id: 'req-other-org', state: 'approved',
    approval_state: 'approved' });
  h.insert({ request_id: 'req-hidden', device_id: 'dev-hidden', state: 'approved',
    approval_state: 'approved' });
  h.insert({ request_id: 'req-suspended', device_id: 'dev-suspended', binding: 'binding-s',
    state: 'approved', approval_state: 'approved' });
  h.insert({ request_id: 'req-old-binding', binding: 'binding-old', state: 'approved',
    approval_state: 'approved' });
  h.insert({
    request_id: 'req-nodetail',
    device_id: 'dev-nodetail',
    binding: 'binding-n',
    state: 'approved',
    approval_state: 'approved',
    operator_key: 'f'.repeat(64),
  });

  const result = approval(h.ctx('owner-1'), 'approval.list', {});
  const ids = result.history.map(item => item.requestId);
  assert.ok(ids.includes('req-waiting'));
  assert.ok(ids.includes('req-opened'));
  assert.ok(ids.includes('req-expired'));
  assert.ok(ids.includes('req-revoked'));
  assert.ok(ids.includes('req-rejected'));
  assert.ok(ids.includes('req-cancelled'));
  for (const excluded of ['req-pending-queue', 'req-other-org', 'req-hidden',
    'req-suspended', 'req-old-binding']) {
    assert.equal(ids.includes(excluded), false, excluded);
  }
  const noDetail = result.history.find(item => item.requestId === 'req-nodetail');
  assert.ok(noDetail);
  assert.equal(noDetail.target, null);
  assert.equal(noDetail.requester, null);
  for (const item of result.history) {
    assert.deepEqual(Object.keys(item).sort(), ITEM_KEYS);
    assert.equal(item.canReject, false);
  }
  const waitingItem = result.history.find(item => item.requestId === waiting.request_id);
  assert.equal(waitingItem.approval, 'approved');
  assert.equal(waitingItem.canRevoke, false);
  assert.equal(result.history.find(item => item.requestId === opened.request_id).state, 'approved');
  assert.equal(result.history.find(item => item.requestId === expired.request_id).reason, 'expired');
});

test('approval list exposes canReject independently of approval and history never rejects', () => {
  const h = harness();
  const own = h.insert({ request_id: 'req-own-reject' });
  const known = h.insert({
    request_id: 'req-known-reject',
    operator_key: approverKey(),
  });
  const unresolved = h.insert({
    request_id: 'req-unresolved-reject',
    operator_key: 'f'.repeat(64),
  });
  h.insert({ request_id: '', operator_key: approverKey() });
  const handled = h.insert({
    request_id: 'req-handled',
    operator_key: approverKey(),
    state: 'pending',
    approval_state: 'approved',
    approver_key: approverKey(),
    approval_at: NOW - 500,
    updated_at: NOW - 500,
  });
  const revoked = h.insert({
    request_id: 'req-revoked-reject',
    operator_key: approverKey(),
    state: 'revoked',
    updated_at: NOW - 400,
  });
  const expired = h.insert({
    request_id: 'req-expired-reject',
    operator_key: approverKey(),
    expires_at: NOW,
    updated_at: NOW - 300,
  });

  const ctx = h.ctx('owner-1');
  const listed = approval(ctx, 'approval.list', {});
  for (const item of listed.items) {
    assert.deepEqual(Object.keys(item).sort(), ITEM_KEYS);
  }
  const ownItem = listed.items.find(item => item.requestId === own.request_id);
  assert.ok(ownItem);
  assert.equal(ownItem.own, true);
  assert.equal(ownItem.canDecide, false);
  assert.equal(ownItem.canReject, false);

  const knownItem = listed.items.find(item => item.requestId === known.request_id);
  assert.ok(knownItem);
  assert.equal(knownItem.own, false);
  assert.equal(knownItem.canDecide, true);
  assert.equal(knownItem.canReject, true);

  const unresolvedItem = listed.items.find(item => item.requestId === unresolved.request_id);
  assert.ok(unresolvedItem);
  assert.equal(unresolvedItem.requester, null);
  assert.equal(unresolvedItem.own, false);
  assert.equal(unresolvedItem.canDecide, false);
  assert.equal(unresolvedItem.canReject, true);

  const missing = listed.items.find(item => item.requestId === '');
  assert.ok(missing);
  assert.equal(missing.requester, null);
  assert.equal(missing.own, false);
  assert.equal(missing.canDecide, false);
  assert.equal(missing.canReject, false);

  for (const id of [handled.request_id, revoked.request_id, expired.request_id]) {
    const entry = listed.history.find(item => item.requestId === id);
    assert.ok(entry, id);
    assert.deepEqual(Object.keys(entry).sort(), ITEM_KEYS);
    assert.equal(entry.canDecide, false);
    assert.equal(entry.canReject, false);
  }
});

test('approval history keeps the last 40 entries', () => {
  const h = harness();
  for (let index = 0; index < 45; index += 1) {
    h.insert({
      request_id: `req-h-${String(index).padStart(2, '0')}`,
      state: 'cancelled',
      reason: 'operator-cancelled',
      updated_at: NOW - 10_000 + index,
      issued_at: NOW - 20_000 + index,
    });
  }
  const result = approval(h.ctx('owner-1'), 'approval.list', {});
  assert.equal(result.history.length, 40);
  assert.equal(result.history[0].requestId, 'req-h-44');
  assert.equal(result.history.at(-1).requestId, 'req-h-05');
});

test('history keeps actionable approved rows visible under terminal churn', () => {
  const h = harness();
  const active = h.insert({
    request_id: 'req-active-revoke',
    state: 'pending',
    consent_state: 'allowed',
    approval_state: 'approved',
    approver_key: approverKey(),
    approval_at: NOW - 5_000,
    updated_at: NOW - 5_000,
  });
  for (let index = 0; index < 45; index += 1) {
    h.insert({
      request_id: `req-terminal-${String(index).padStart(2, '0')}`,
      state: 'cancelled',
      reason: 'operator-cancelled',
      updated_at: NOW - 100 + index,
      issued_at: NOW - 200 + index,
    });
  }
  const result = approval(h.ctx('approver-1'), 'approval.list', {});
  const kept = result.history.find(item => item.requestId === active.request_id);
  assert.ok(kept);
  assert.equal(kept.approval, 'approved');
  assert.equal(kept.consent, 'allowed');
  assert.equal(kept.state, 'pending');
  assert.equal(kept.canRevoke, true);
  assert.equal(kept.canDecide, false);
  assert.equal(
    result.history.filter(item => item.requestId.startsWith('req-terminal-')).length,
    40,
  );
});

test('unresolved requester blocks approval but allows rejection and safe revocation', () => {
  const h = harness();
  const unknownKey = 'f'.repeat(64);
  const pending = h.insert({
    request_id: 'req-unknown-pending',
    operator_key: unknownKey,
  });
  const revocable = h.insert({
    request_id: 'req-unknown-revocable',
    operator_key: unknownKey,
    state: 'pending',
    approval_state: 'approved',
    approver_key: approverKey(),
    approval_at: NOW - 500,
    updated_at: NOW - 500,
  });
  const ctx = h.ctx('approver-1');
  const listed = approval(ctx, 'approval.list', {});
  const item = listed.items.find(entry => entry.requestId === pending.request_id);
  assert.ok(item);
  assert.equal(item.requester, null);
  assert.equal(item.canDecide, false);
  assert.equal(item.canReject, true);
  const historyItem = listed.history.find(entry => entry.requestId === revocable.request_id);
  assert.ok(historyItem);
  assert.equal(historyItem.requester, null);
  assert.equal(historyItem.canReject, false);
  assert.equal(historyItem.canRevoke, true);

  assert.throws(
    () => approval(ctx, 'approval.decide', { requestId: pending.request_id, allow: true }),
    errorWith(403, 'forbidden'),
  );
  assert.equal(h.read(pending.request_id).approval_state, 'pending');
  assert.equal(h.auditEvents.some(event => event.event === 'connection.approved'), false);

  assert.throws(
    () => approval(
      h.ctx('approver-1', { stepUp: undefined }), 'approval.decide',
      { requestId: pending.request_id, allow: false },
    ),
    errorWith(403, 'fresh-mfa-required'),
  );
  assert.equal(h.read(pending.request_id).approval_state, 'pending');
  assert.equal(h.read(pending.request_id).state, 'pending');

  const rejected = approval(ctx, 'approval.decide', {
    requestId: pending.request_id,
    allow: false,
  });
  assert.equal(h.read(pending.request_id).approval_state, 'rejected');
  assert.equal(
    rejected.history.find(entry => entry.requestId === pending.request_id).canRevoke,
    false,
  );
  assert.ok(h.auditEvents.some(event => event.event === 'connection.rejected'));

  if (typeof connection.revokeApproval === 'function') {
    approval(ctx, 'approval.revoke', { requestId: revocable.request_id });
    assert.equal(h.read(revocable.request_id).state, 'revoked');
  }
});

test('requester lookup resolves known members beyond the first 1024', () => {
  const h = harness();
  const members = [];
  for (let index = 0; index < 1024; index += 1) {
    members.push({
      id: `member-${index}`,
      issuer: ISSUER,
      subject: `sub-member-${index}`,
      label: `Member ${index}`,
    });
  }
  members.push(MEMBERS[0], MEMBERS[1]);
  const row = h.insert({
    request_id: 'req-deep-member',
    operator_key: approverKey(),
  });
  const ctx = h.ctx('owner-1');
  ctx.config.members = members;
  const listed = approval(ctx, 'approval.list', {});
  const item = listed.items.find(entry => entry.requestId === row.request_id);
  assert.ok(item);
  assert.equal(item.requester, 'Approver One');
  assert.equal(item.canDecide, true);

  const decided = approval(ctx, 'approval.decide', {
    requestId: row.request_id,
    allow: true,
  });
  assert.equal(h.read(row.request_id).approval_state, 'approved');
  assert.equal(decided.items.some(entry => entry.requestId === row.request_id), false);
  assert.ok(decided.history.some(entry => entry.requestId === row.request_id &&
    entry.canRevoke === true));
});

test('expiry boundary audits through connections and moves rows to history', () => {
  const h = harness();
  const expiring = h.insert({ request_id: 'req-expiring', expires_at: NOW });
  const live = h.insert({ request_id: 'req-live', expires_at: NOW + 1 });
  const result = approval(h.ctx('owner-1'), 'approval.list', {});
  assert.deepEqual(result.items.map(item => item.requestId), [live.request_id]);
  const expired = result.history.find(item => item.requestId === expiring.request_id);
  assert.ok(expired);
  assert.equal(expired.state, 'expired');
  assert.equal(expired.reason, 'expired');
  assert.ok(h.auditEvents.some(event =>
    event.event === 'connection.expired' &&
    event.summary.includes(expiring.request_id)));
});

test('approval enforces strict input and admin gating', () => {
  const h = harness();
  const row = h.insert({ request_id: 'req-input' });
  const ctx = h.ctx('owner-1');

  for (const payload of [null, [], undefined, { extra: true }]) {
    assert.throws(() => approval(ctx, 'approval.list', payload), errorWith(400, 'invalid-payload'));
  }
  for (const payload of [
    { requestId: row.request_id },
    { requestId: row.request_id, allow: 'yes' },
    { requestId: row.request_id, allow: true, extra: 1 },
    { requestId: 'bad id', allow: true },
  ]) {
    assert.throws(
      () => approval(ctx, 'approval.decide', payload),
      errorWith(400, 'invalid-payload'),
    );
  }
  for (const payload of [
    { requestId: row.request_id, extra: 1 },
    { requestId: 'bad id' },
    {},
  ]) {
    assert.throws(
      () => approval(ctx, 'approval.revoke', payload),
      errorWith(400, 'invalid-payload'),
    );
  }
  assert.throws(() => approval(ctx, 'approval.unknown', {}), errorWith(404, 'unknown-action'));

  const nonAdmin = h.ctx('owner-1', { admin: false });
  assert.throws(() => approval(nonAdmin, 'approval.list', {}), errorWith(403, 'forbidden'));

  const lyingAdmin = h.ctx('owner-1', { admin: false });
  lyingAdmin.requireAdmin = () => {};
  assert.throws(() => approval(lyingAdmin, 'approval.list', {}), errorWith(403, 'forbidden'));

  const noGuard = h.ctx('owner-1');
  delete noGuard.requireAdmin;
  assert.throws(() => approval(noGuard, 'approval.list', {}), errorWith(503, 'unavailable'));
});

test('approval.list pages beyond 100 oldest rows and keeps scope and self-decision rules', () => {
  const h = harness();
  const own = [];
  for (let index = 0; index < 100; index += 1) {
    own.push(h.insert({
      request_id: `req-page-${String(index).padStart(3, '0')}`,
      issued_at: NOW - 10_000 + index,
      attempt_id: randomUUID(),
    }));
  }
  const eligible = h.insert({
    request_id: 'req-page-eligible',
    operator_key: approverKey(),
    issued_at: NOW - 5_000,
    attempt_id: randomUUID(),
  });
  h.insert({
    organization_id: 'org-2',
    request_id: 'req-org2-oldest',
    operator_key: approverKey(),
    issued_at: NOW - 20_000,
    attempt_id: randomUUID(),
  });

  const owner = h.ctx('owner-1');
  const first = approval(owner, 'approval.list', {});
  assert.equal(first.nextAfter, own[99].request_id);
  assert.deepEqual(first.items.map(item => item.requestId), own.map(row => row.request_id));
  assert.equal(first.items.every(item =>
    item.own && !item.canDecide && !item.canReject), true);

  const second = approval(owner, 'approval.list', { after: first.nextAfter });
  assert.deepEqual(second.items.map(item => item.requestId), [eligible.request_id]);
  assert.equal('nextAfter' in second, false);
  const [item] = second.items;
  assert.deepEqual(Object.keys(item).sort(), ITEM_KEYS);
  assert.equal(item.own, false);
  assert.equal(item.canDecide, true);
  assert.equal(item.canReject, true);
  assert.equal(item.requester, 'Approver One');
  assert.equal(item.target, 'Lobby Mac');

  assert.throws(
    () => approval(owner, 'approval.decide', { requestId: own[0].request_id, allow: true }),
    errorWith(403, 'forbidden'),
  );
  assert.equal(h.read(own[0].request_id).approval_state, 'pending');

  const text = JSON.stringify({ first, second });
  for (const hidden of [ownerKey(), approverKey(), 'a'.repeat(64), 'req-org2-oldest',
    'sub-owner', 'sub-approver']) {
    assert.equal(text.includes(hidden), false, hidden);
  }
});

const BULK_DEFAULTS = {
  organization_id: ORG,
  request_id: '',
  device_id: 'dev-1',
  binding: 'binding-1',
  generation: 1,
  mode: 'desktop',
  client: 'web',
  operator_key: ownerKey(),
  session_revision_hash: 'a'.repeat(64),
  state: 'pending',
  consent_state: 'none',
  approval_state: 'pending',
  approver_key: null,
  issued_at: NOW - 1000,
  expires_at: NOW + 120_000,
  updated_at: NOW - 1000,
  consent_at: null,
  consent_sequence: null,
  consent_policy_version: null,
  consent_binding: null,
  consent_generation: null,
  approval_at: null,
  opened_at: null,
  opened_by_key: null,
  ended_at: null,
  reason: null,
};

function bulkInsert(h, count, overridesFor) {
  const columns = Object.keys(BULK_DEFAULTS);
  const statement = h.db.prepare(`
    INSERT INTO console_connection_request (${columns.join(', ')})
    VALUES (${columns.map(() => '?').join(', ')})
  `);
  const rows = [];
  h.db.exec('BEGIN');
  try {
    for (let index = 0; index < count; index += 1) {
      const row = {
        ...BULK_DEFAULTS,
        request_id: `req-bulk-${String(index).padStart(5, '0')}`,
        ...overridesFor(index),
      };
      statement.run(...columns.map(column => row[column]));
      rows.push(row);
    }
    h.db.exec('COMMIT');
  } catch (error) {
    h.db.exec('ROLLBACK');
    throw error;
  }
  return rows;
}

function compareHistoryDesc(a, b) {
  const aKey = a.approval_at ?? a.issued_at;
  const bKey = b.approval_at ?? b.issued_at;
  if (aKey !== bKey) return bKey - aKey;
  if (a.issued_at !== b.issued_at) return b.issued_at - a.issued_at;
  if (a.request_id === b.request_id) return 0;
  return a.request_id < b.request_id ? 1 : -1;
}

function activeHistory(result) {
  return result.history.filter(item =>
    item.state === 'pending' || item.state === 'approved');
}

function terminalHistory(result) {
  return result.history.filter(item =>
    item.state !== 'pending' && item.state !== 'approved');
}

test('pending first page finds eligible entry after 10,000 ineligible nonexpired rows', () => {
  const h = harness();
  bulkInsert(h, 10_000, index => {
    const suspended = index % 2 === 0;
    return {
      request_id: `req-scan-${String(index).padStart(5, '0')}`,
      device_id: suspended ? 'dev-suspended' : 'dev-1',
      binding: suspended ? 'binding-s' : 'binding-wrong',
      generation: 1,
      issued_at: NOW - 100_000 + index,
      updated_at: NOW - 100_000 + index,
      expires_at: NOW + 120_000,
    };
  });
  const eligible = h.insert({
    request_id: 'req-scan-eligible',
    device_id: 'dev-1',
    binding: 'binding-1',
    generation: 1,
    operator_key: approverKey(),
    issued_at: NOW - 1,
    updated_at: NOW - 1,
    expires_at: NOW + 120_000,
  });

  const result = approval(h.ctx('owner-1'), 'approval.list', {});
  assert.deepEqual(result.items.map(item => item.requestId), [eligible.request_id]);
  assert.equal('nextAfter' in result, false);
  const [item] = result.items;
  assert.equal(item.own, false);
  assert.equal(item.canDecide, true);
  assert.equal(item.requester, 'Approver One');
  assert.equal(item.target, 'Lobby Mac');
  assert.equal(result.history.some(entry => entry.requestId === eligible.request_id), false);
});

test('overdue approved history is never shown active revocable after expiry budget exhaustion', () => {
  const h = harness();
  bulkInsert(h, 10_000, index => {
    const suspended = index % 2 === 0;
    return {
      request_id: `req-overdue-${String(index).padStart(5, '0')}`,
      device_id: suspended ? 'dev-suspended' : 'dev-1',
      binding: suspended ? 'binding-s' : 'binding-old',
      generation: 1,
      state: 'pending',
      approval_state: 'approved',
      approver_key: approverKey(),
      issued_at: NOW - 3000 - index,
      updated_at: NOW - 3000 - index,
      expires_at: NOW - 1000,
    };
  });
  const overdue = h.insert({
    request_id: 'req-overdue-approved',
    device_id: 'dev-1',
    binding: 'binding-1',
    generation: 1,
    state: 'pending',
    approval_state: 'approved',
    approver_key: approverKey(),
    issued_at: NOW - 20_000,
    updated_at: NOW - 20_000,
    expires_at: NOW - 1000,
  });

  const result = approval(h.ctx('approver-1'), 'approval.list', {});
  const overdueEntry = result.history.find(item => item.requestId === overdue.request_id);
  if (overdueEntry !== undefined) {
    assert.notEqual(overdueEntry.state, 'pending');
    assert.notEqual(overdueEntry.state, 'approved');
    assert.equal(overdueEntry.canRevoke, false);
  }
  const activeIds = activeHistory(result).map(item => item.requestId);
  assert.equal(activeIds.includes(overdue.request_id), false);
  assert.equal(
    result.history.some(item => item.requestId === overdue.request_id && item.canRevoke === true),
    false,
  );
});

test('live approved history pages 100 active rows in stable order with nextHistoryAfter', () => {
  const h = harness();
  const inserted = bulkInsert(h, 101, index => ({
    request_id: `req-live-${String(index).padStart(3, '0')}`,
    device_id: 'dev-1',
    binding: 'binding-1',
    generation: 1,
    state: index % 2 === 0 ? 'pending' : 'approved',
    approval_state: 'approved',
    approver_key: approverKey(),
    issued_at: NOW - 50_000 + (index % 3),
    updated_at: NOW - 40_000 + Math.floor(index / 4),
    expires_at: NOW + 120_000,
  }));
  const expected = [...inserted].sort(compareHistoryDesc)
    .map(row => row.request_id);
  const ctx = h.ctx('approver-1');

  const first = approval(ctx, 'approval.list', {});
  const firstActive = activeHistory(first);
  assert.equal(firstActive.length, 100);
  assert.deepEqual(firstActive.map(item => item.requestId), expected.slice(0, 100));
  assert.equal(first.nextHistoryAfter, expected[99]);
  for (const item of firstActive) {
    assert.deepEqual(Object.keys(item).sort(), ITEM_KEYS);
    assert.equal(item.canRevoke, true);
    assert.equal(item.canDecide, false);
    assert.equal(item.canReject, false);
  }

  const second = approval(ctx, 'approval.list', { historyAfter: first.nextHistoryAfter });
  const secondActive = activeHistory(second);
  assert.deepEqual(secondActive.map(item => item.requestId), [expected[100]]);
  assert.equal(second.nextHistoryAfter ?? null, null);
});

test('exactly 100 active history rows omit nextHistoryAfter', () => {
  const h = harness();
  bulkInsert(h, 100, index => ({
    request_id: `req-exact-${String(index).padStart(3, '0')}`,
    state: 'pending',
    approval_state: 'approved',
    approver_key: approverKey(),
    issued_at: NOW - 2000 + index,
    updated_at: NOW - 1000 + index,
    expires_at: NOW + 120_000,
  }));
  const result = approval(h.ctx('approver-1'), 'approval.list', {});
  assert.equal(activeHistory(result).length, 100);
  assert.equal(result.nextHistoryAfter ?? null, null);
});

test('historyAfter composes with unrelated pending after cursor', () => {
  const h = harness();
  const pendingRows = bulkInsert(h, 101, index => ({
    request_id: `req-pend-${String(index).padStart(3, '0')}`,
    operator_key: ownerKey(),
    issued_at: NOW - 100_000 + index,
    updated_at: NOW - 100_000 + index,
    expires_at: NOW + 120_000,
  }));
  const activeRows = bulkInsert(h, 101, index => ({
    request_id: `req-hist-${String(index).padStart(3, '0')}`,
    state: 'pending',
    approval_state: 'approved',
    approver_key: approverKey(),
    issued_at: NOW - 50_000 + index,
    updated_at: NOW - 40_000 + index,
    expires_at: NOW + 120_000,
  }));
  const expectedActive = [...activeRows].sort(compareHistoryDesc)
    .map(row => row.request_id);
  const ctx = h.ctx('owner-1');

  const first = approval(ctx, 'approval.list', {});
  assert.deepEqual(
    first.items.map(item => item.requestId),
    pendingRows.slice(0, 100).map(row => row.request_id),
  );
  assert.equal(typeof first.nextAfter, 'string');
  assert.equal(first.nextHistoryAfter, expectedActive[99]);

  const historyOnly = approval(ctx, 'approval.list', { historyAfter: first.nextHistoryAfter });
  assert.deepEqual(
    historyOnly.items.map(item => item.requestId),
    first.items.map(item => item.requestId),
  );
  assert.equal(historyOnly.nextAfter, first.nextAfter);
  assert.deepEqual(activeHistory(historyOnly).map(item => item.requestId), [expectedActive[100]]);

  const combined = approval(ctx, 'approval.list', {
    after: first.nextAfter,
    historyAfter: first.nextHistoryAfter,
  });
  assert.deepEqual(
    combined.items.map(item => item.requestId),
    [pendingRows[100].request_id],
  );
  assert.equal('nextAfter' in combined, false);
  assert.deepEqual(activeHistory(combined).map(item => item.requestId), [expectedActive[100]]);
  assert.equal(combined.nextHistoryAfter ?? null, null);
});

test('invalid and foreign history cursors are rejected without exposing other orgs', () => {
  const h = harness();
  const pendingAnchor = h.insert({ request_id: 'req-local-pending' });
  const local = h.insert({
    request_id: 'req-local-active',
    state: 'pending',
    approval_state: 'approved',
    approver_key: approverKey(),
    updated_at: NOW - 100,
    issued_at: NOW - 100,
    expires_at: NOW + 120_000,
  });
  const terminal = h.insert({
    request_id: 'req-local-terminal',
    state: 'cancelled',
    reason: 'operator-cancelled',
    updated_at: NOW - 200,
    issued_at: NOW - 200,
  });
  const foreign = h.insert({
    organization_id: 'org-2',
    request_id: 'req-foreign-active',
    state: 'pending',
    approval_state: 'approved',
    approver_key: approverKey(),
    updated_at: NOW - 50,
    issued_at: NOW - 50,
    expires_at: NOW + 120_000,
  });
  const ctx = h.ctx('owner-1');

  for (const payload of [
    { historyAfter: 'bad id' },
    { historyAfter: '' },
    { historyAfter: 42 },
    { historyAfter: 'a'.repeat(65) },
    { historyAfter: null },
    { after: pendingAnchor.request_id, historyAfter: 'bad id' },
    { historyAfter: local.request_id, extra: true },
  ]) {
    assert.throws(
      () => approval(ctx, 'approval.list', payload),
      errorWith(400, 'invalid-payload'),
      JSON.stringify(payload),
    );
  }

  for (const historyAfter of [foreign.request_id, 'req-missing-history', terminal.request_id]) {
    let thrown = null;
    try {
      approval(ctx, 'approval.list', { historyAfter });
    } catch (error) {
      thrown = error;
    }
    assert.ok(thrown !== null, historyAfter);
    assert.ok(thrown.status >= 400 && thrown.status < 500, historyAfter);
    assert.equal(JSON.stringify(thrown).includes('org-2'), false);
  }

  const listed = approval(ctx, 'approval.list', {});
  assert.equal(activeHistory(listed).some(item => item.requestId === local.request_id), true);
  for (const section of [listed.items, listed.history]) {
    assert.equal(section.some(item => item.requestId === foreign.request_id), false);
  }
  const text = JSON.stringify(listed);
  for (const hidden of [foreign.request_id, 'org-2', ownerKey(), approverKey()]) {
    assert.equal(text.includes(hidden), false, hidden);
  }
});

test('terminal history remains separate from active history pagination limit', () => {
  const h = harness();
  const activeRows = bulkInsert(h, 101, index => ({
    request_id: `req-term-act-${String(index).padStart(3, '0')}`,
    state: 'pending',
    approval_state: 'approved',
    approver_key: approverKey(),
    issued_at: NOW - 60_000 + index,
    updated_at: NOW - 50_000 + index,
    expires_at: NOW + 120_000,
  }));
  const terminalRows = bulkInsert(h, 45, index => ({
    request_id: `req-term-end-${String(index).padStart(2, '0')}`,
    state: 'cancelled',
    reason: 'operator-cancelled',
    issued_at: NOW - 30_000 + index,
    updated_at: NOW - 20_000 + index,
    expires_at: NOW + 120_000,
  }));
  const expectedActive = [...activeRows].sort(compareHistoryDesc)
    .map(row => row.request_id);
  const ctx = h.ctx('approver-1');

  const first = approval(ctx, 'approval.list', {});
  assert.deepEqual(activeHistory(first).map(item => item.requestId), expectedActive.slice(0, 100));
  assert.equal(first.nextHistoryAfter, expectedActive[99]);
  const firstTerminal = terminalHistory(first);
  assert.equal(firstTerminal.length, 40);
  assert.equal(
    firstTerminal.every(item => item.state === 'cancelled' && item.canRevoke === false),
    true,
  );
  assert.equal(firstTerminal[0].requestId, terminalRows[44].request_id);
  assert.equal(firstTerminal.at(-1).requestId, terminalRows[5].request_id);
  assert.equal(
    firstTerminal.some(item => item.requestId === terminalRows[0].request_id),
    false,
  );

  const second = approval(ctx, 'approval.list', { historyAfter: first.nextHistoryAfter });
  assert.deepEqual(
    activeHistory(second).map(item => item.requestId),
    [expectedActive[100]],
  );
  const secondTerminal = terminalHistory(second);
  assert.equal(secondTerminal.length, 40);
  assert.equal(secondTerminal[0].requestId, terminalRows[44].request_id);
  assert.equal(second.nextHistoryAfter ?? null, null);
});

function ineligiblePendingOverrides(prefix, index, eligible) {
  const suspended = index % 2 === 0;
  return {
    request_id: `${prefix}${String(index).padStart(5, '0')}`,
    device_id: eligible ? 'dev-1' : (suspended ? 'dev-suspended' : 'dev-1'),
    binding: eligible ? 'binding-1' : (suspended ? 'binding-s' : 'binding-wrong'),
    generation: 1,
    operator_key: eligible ? approverKey() : ownerKey(),
    issued_at: NOW - 100_000 + index,
    updated_at: NOW - 100_000 + index,
    expires_at: NOW + 120_000,
  };
}

test('pending single eligible at position 10,000 is returned without nextAfter', () => {
  const h = harness();
  bulkInsert(h, 9_999, index =>
    ineligiblePendingOverrides('req-edge-inel-', index, false));
  const eligible = h.insert({
    request_id: 'req-edge-last',
    device_id: 'dev-1',
    binding: 'binding-1',
    generation: 1,
    operator_key: approverKey(),
    issued_at: NOW - 1,
    updated_at: NOW - 1,
    expires_at: NOW + 120_000,
  });

  const result = approval(h.ctx('owner-1'), 'approval.list', {});
  assert.deepEqual(result.items.map(item => item.requestId), [eligible.request_id]);
  assert.equal('nextAfter' in result, false);
  const [item] = result.items;
  assert.equal(item.own, false);
  assert.equal(item.canDecide, true);
  assert.equal(item.canReject, true);
  assert.equal(item.requester, 'Approver One');
  assert.equal(item.target, 'Lobby Mac');
  assert.equal(result.history.some(entry => entry.requestId === eligible.request_id), false);
});

test('exact 10,000 boundary with a few eligible rows omits nextAfter', () => {
  const h = harness();
  const firstEligible = 9_997;
  const inserted = bulkInsert(h, 10_000, index =>
    ineligiblePendingOverrides('req-bound-', index, index >= firstEligible));
  const expected = inserted.slice(firstEligible).map(row => row.request_id);
  assert.equal(expected.length, 3);

  const result = approval(h.ctx('owner-1'), 'approval.list', {});
  assert.deepEqual(result.items.map(item => item.requestId), expected);
  assert.equal('nextAfter' in result, false);
  for (const item of result.items) {
    assert.deepEqual(Object.keys(item).sort(), ITEM_KEYS);
    assert.equal(item.own, false);
    assert.equal(item.canDecide, true);
    assert.equal(item.canReject, true);
  }
});

test('full pending page plus one eligible is the only continuation cursor', () => {
  const h = harness();
  const firstEligible = 9_899;
  const inserted = bulkInsert(h, 10_000, index =>
    ineligiblePendingOverrides('req-cont-', index, index >= firstEligible));
  const expected = inserted.slice(firstEligible).map(row => row.request_id);
  assert.equal(expected.length, 101);
  const ctx = h.ctx('owner-1');

  const first = approval(ctx, 'approval.list', {});
  assert.equal(first.items.length, 100);
  assert.deepEqual(first.items.map(item => item.requestId), expected.slice(0, 100));
  assert.equal(first.nextAfter, expected[99]);
  assert.equal(
    first.items.every(item => !item.own && item.canDecide && item.canReject),
    true,
  );

  const second = approval(ctx, 'approval.list', { after: first.nextAfter });
  assert.deepEqual(second.items.map(item => item.requestId), [expected[100]]);
  assert.equal('nextAfter' in second, false);
  const [tail] = second.items;
  assert.equal(tail.own, false);
  assert.equal(tail.canDecide, true);
  assert.equal(tail.canReject, true);
});

test('active history consults opt-in session verdict with the hash only and skips ended rows', () => {
  const h = harness();
  const activeHash = 'b'.repeat(64);
  const endedHash = 'c'.repeat(64);
  const live = h.insert({
    request_id: 'req-session-live',
    operator_key: ownerKey(),
    session_revision_hash: activeHash,
    state: 'pending',
    approval_state: 'approved',
    approver_key: approverKey(),
    approval_at: NOW - 400,
    updated_at: NOW - 400,
    issued_at: NOW - 400,
    expires_at: NOW + 120_000,
  });
  const ended = h.insert({
    request_id: 'req-session-ended',
    operator_key: ownerKey(),
    session_revision_hash: endedHash,
    state: 'pending',
    approval_state: 'approved',
    approver_key: approverKey(),
    approval_at: NOW - 300,
    updated_at: NOW - 300,
    issued_at: NOW - 300,
    expires_at: NOW + 120_000,
  });
  const ctx = h.ctx('approver-1');
  const calls = [];
  ctx.isConsoleSessionActive = (...args) => {
    calls.push(args);
    return args.length === 1 && args[0] === activeHash;
  };

  const listed = approval(ctx, 'approval.list', {});
  const listedIds = listed.history.map(item => item.requestId);
  assert.equal(listedIds.includes(live.request_id), true);
  assert.equal(listedIds.includes(ended.request_id), false);
  const liveItem = listed.history.find(item => item.requestId === live.request_id);
  assert.ok(liveItem);
  assert.equal(liveItem.own, false);
  assert.equal(liveItem.requester, 'Owner One');
  assert.equal(liveItem.state, 'pending');
  assert.equal(liveItem.approval, 'approved');
  assert.equal(liveItem.canRevoke, true);

  assert.ok(calls.length > 0);
  for (const args of calls) {
    assert.equal(args.length, 1);
    assert.equal(typeof args[0], 'string');
    assert.equal(/^[0-9a-f]{64}$/.test(args[0]), true);
  }
  const consulted = new Set(calls.map(args => args[0]));
  assert.equal(consulted.size, 2);
  assert.equal(consulted.has(activeHash), true, 'active entry consulted');
  assert.equal(consulted.has(endedHash), true, 'ended entry consulted');

  const text = JSON.stringify(listed);
  for (const hidden of [activeHash, endedHash, ownerKey(), approverKey()]) {
    assert.equal(text.includes(hidden), false, 'raw identifier leaked');
  }

  let stale = null;
  try {
    approval(ctx, 'approval.list', { historyAfter: ended.request_id });
  } catch (error) {
    stale = error;
  }
  assert.ok(stale !== null, 'ended anchor rejected');
  assert.equal(stale.status, 409);
  assert.equal(stale.code, 'stale-approval-cursor');
  const staleText = JSON.stringify(stale);
  assert.equal(staleText.includes(activeHash), false, 'active hash leaked');
  assert.equal(staleText.includes(endedHash), false, 'ended hash leaked');

  const anchored = approval(ctx, 'approval.list', { historyAfter: live.request_id });
  assert.equal(activeHistory(anchored).length, 0);
  assert.equal(anchored.nextHistoryAfter ?? null, null);
});

test('missing or throwing session verdict never treats rows as confirmed dead', () => {
  for (const kind of ['absent', 'undefined', 'throwing']) {
    const h = harness();
    const pending = h.insert({
      request_id: 'req-verdict-pending',
      session_revision_hash: 'd'.repeat(64),
      issued_at: NOW - 500,
      updated_at: NOW - 500,
    });
    const active = h.insert({
      request_id: 'req-verdict-active',
      session_revision_hash: 'e'.repeat(64),
      state: 'pending',
      approval_state: 'approved',
      approver_key: approverKey(),
      approval_at: NOW - 400,
      issued_at: NOW - 400,
      updated_at: NOW - 400,
      expires_at: NOW + 120_000,
    });
    const ctx = h.ctx('approver-1');
    let calls = 0;
    if (kind === 'undefined') {
      ctx.isConsoleSessionActive = () => {
        calls += 1;
        return undefined;
      };
    } else if (kind === 'throwing') {
      ctx.isConsoleSessionActive = () => {
        calls += 1;
        throw new Error('session store unavailable');
      };
    }

    if (kind === 'absent') {
      const listed = approval(ctx, 'approval.list', {});
      assert.equal(
        listed.items.some(item => item.requestId === pending.request_id),
        true,
        kind,
      );
      const activeItem = listed.history.find(item => item.requestId === active.request_id);
      assert.ok(activeItem, kind);
      assert.equal(activeItem.canRevoke, true, kind);
      assert.equal(calls, 0, kind);
    } else {
      assert.throws(
        () => approval(ctx, 'approval.list', {}),
        errorWith(503, 'unavailable'),
        kind,
      );
      assert.throws(
        () => approval(ctx, 'approval.decide', {
          requestId: pending.request_id,
          allow: true,
        }),
        errorWith(503, 'unavailable'),
        kind,
      );
      assert.ok(calls > 0, kind);
      assert.equal(h.auditEvents.length, 0, kind);
    }

    for (const row of [pending, active]) {
      const stored = h.read(row.request_id);
      assert.equal(stored.state, row.state, kind);
      assert.equal(stored.approval_state, row.approval_state, kind);
      assert.equal(stored.reason, null, kind);
      assert.equal(stored.updated_at, row.updated_at, kind);
    }
    assert.equal(
      h.auditEvents.some(event => event.event === 'connection.revoked'),
      false,
      kind,
    );
  }
});

test('approval.revoke treats unavailable session verdict as 503 and false as session-invalid', () => {
  for (const kind of ['undefined', 'throwing']) {
    const h = harness();
    const hash = 'b'.repeat(64);
    const row = h.insert({
      request_id: `req-revoke-${kind}`,
      device_id: 'dev-1',
      binding: 'binding-1',
      generation: 1,
      state: 'pending',
      approval_state: 'approved',
      approver_key: approverKey(),
      session_revision_hash: hash,
      approval_at: NOW - 500,
      issued_at: NOW - 500,
      updated_at: NOW - 500,
      expires_at: NOW + 120_000,
    });
    const ctx = h.ctx('approver-1');
    const calls = [];
    ctx.isConsoleSessionActive = (...args) => {
      calls.push(args);
      if (kind === 'throwing') throw new Error('session store unavailable');
      return undefined;
    };
    assert.throws(
      () => approval(ctx, 'approval.revoke', { requestId: row.request_id }),
      errorWith(503, 'unavailable'),
      kind,
    );
    assert.ok(calls.length > 0, kind);
    for (const args of calls) assert.deepEqual(args, [hash], kind);
    const stored = h.read(row.request_id);
    assert.equal(stored.state, 'pending', kind);
    assert.equal(stored.approval_state, 'approved', kind);
    assert.equal(stored.reason, null, kind);
    assert.equal(stored.updated_at, row.updated_at, kind);
    assert.equal(stored.ended_at, null, kind);
    assert.equal(h.auditEvents.length, 0, kind);
  }

  const h = harness();
  const hash = 'c'.repeat(64);
  const row = h.insert({
    request_id: 'req-revoke-false',
    device_id: 'dev-1',
    binding: 'binding-1',
    generation: 1,
    state: 'pending',
    approval_state: 'approved',
    approver_key: approverKey(),
    session_revision_hash: hash,
    approval_at: NOW - 500,
    issued_at: NOW - 500,
    updated_at: NOW - 500,
    expires_at: NOW + 120_000,
  });
  const ctx = h.ctx('approver-1');
  const calls = [];
  ctx.isConsoleSessionActive = (...args) => {
    calls.push(args);
    return false;
  };
  let blocked = null;
  try {
    approval(ctx, 'approval.revoke', { requestId: row.request_id });
  } catch (error) {
    blocked = error;
  }
  assert.ok(blocked !== null, 'session-invalid must block revoke');
  assert.equal(blocked.status, 409);
  assert.ok(blocked.code === 'revoked' || blocked.code === 'session-invalid',
    `unexpected code ${blocked.code}`);
  assert.notEqual(blocked.code, 'approval-revoked');
  assert.ok(calls.length > 0);
  for (const args of calls) assert.deepEqual(args, [hash]);
  const stored = h.read(row.request_id);
  assert.equal(stored.state, 'revoked');
  assert.equal(stored.reason, 'session-invalid');
  const revokedEvents = h.auditEvents.filter(event => event.event === 'connection.revoked');
  assert.equal(revokedEvents.length, 1);
  assert.equal(revokedEvents[0].summary.includes('session-invalid'), true);
  assert.equal(revokedEvents[0].summary.includes('approval-revoked'), false);
  assert.equal(h.auditEvents.some(event => event.summary.includes('approval-revoked')), false);
});

test('first historyAfter on an unseeded empty database is a clean stale cursor', () => {
  const h = harness({ seeded: false });
  assert.throws(
    () => approval(h.ctx('owner-1'), 'approval.list', {
      historyAfter: 'req-empty-anchor',
    }),
    errorWith(409, 'stale-approval-cursor'),
  );
});

test('active history paging stays complete when a later row updated_at moves past the cursor', () => {
  const h = harness();
  const count = 105;
  const rows = bulkInsert(h, count, index => {
    const time = NOW - 5_000 - index;
    return {
      request_id: `req-move-${String(index).padStart(3, '0')}`,
      device_id: 'dev-1',
      binding: 'binding-1',
      generation: 1,
      state: index % 2 === 0 ? 'pending' : 'approved',
      approval_state: 'approved',
      approver_key: approverKey(),
      issued_at: time,
      approval_at: index % 2 === 0 ? time : null,
      updated_at: time,
      expires_at: NOW + 120_000,
    };
  });
  const expected = [...rows].sort(compareHistoryDesc).map(row => row.request_id);
  const ctx = h.ctx('approver-1');

  const first = approval(ctx, 'approval.list', {});
  const firstActive = activeHistory(first);
  assert.equal(firstActive.length, 100);
  assert.deepEqual(firstActive.map(item => item.requestId), expected.slice(0, 100));
  assert.equal(first.nextHistoryAfter, expected[99]);

  const movedId = expected[101];
  const movedAt = NOW + 4_000;
  const anchor = rows.find(row => row.request_id === expected[99]);
  assert.ok(movedAt > anchor.updated_at);
  const changed = h.db.prepare(`
    UPDATE console_connection_request
    SET opened_at = ?, opened_by_key = ?, updated_at = ?
    WHERE organization_id = ? AND request_id = ?
  `).run(NOW, ownerKey(), movedAt, ORG, movedId);
  assert.equal(changed.changes, 1);

  const second = approval(ctx, 'approval.list', { historyAfter: first.nextHistoryAfter });
  const secondActive = activeHistory(second);
  assert.deepEqual(secondActive.map(item => item.requestId), expected.slice(100));
  assert.equal(second.nextHistoryAfter ?? null, null);
  const combined = [...firstActive, ...secondActive].map(item => item.requestId);
  assert.equal(new Set(combined).size, count);
  assert.deepEqual([...combined].sort(), [...expected].sort());
});

test('active history paging stays complete when the anchor updated_at changes between reads', () => {
  const h = harness();
  const count = 105;
  const rows = bulkInsert(h, count, index => {
    const time = NOW - 7_000 - index;
    return {
      request_id: `req-anchor-${String(index).padStart(3, '0')}`,
      device_id: 'dev-1',
      binding: 'binding-1',
      generation: 1,
      state: index % 2 === 0 ? 'pending' : 'approved',
      approval_state: 'approved',
      approver_key: approverKey(),
      issued_at: time,
      approval_at: index % 3 === 0 ? time : null,
      updated_at: time,
      expires_at: NOW + 120_000,
    };
  });
  const expected = [...rows].sort(compareHistoryDesc).map(row => row.request_id);
  const ctx = h.ctx('approver-1');

  const first = approval(ctx, 'approval.list', {});
  const firstActive = activeHistory(first);
  assert.equal(firstActive.length, 100);
  assert.deepEqual(firstActive.map(item => item.requestId), expected.slice(0, 100));
  assert.equal(first.nextHistoryAfter, expected[99]);

  const changed = h.db.prepare(`
    UPDATE console_connection_request
    SET opened_at = ?, opened_by_key = ?, updated_at = ?
    WHERE organization_id = ? AND request_id = ?
  `).run(NOW, ownerKey(), NOW + 9_000, ORG, expected[99]);
  assert.equal(changed.changes, 1);

  const second = approval(ctx, 'approval.list', { historyAfter: first.nextHistoryAfter });
  const secondActive = activeHistory(second);
  assert.deepEqual(secondActive.map(item => item.requestId), expected.slice(100));
  assert.equal(second.nextHistoryAfter ?? null, null);
  const combined = [...firstActive, ...secondActive].map(item => item.requestId);
  assert.equal(new Set(combined).size, count);
  assert.deepEqual([...combined].sort(), [...expected].sort());
});

test('active history orders by immutable approval time rather than updated_at', () => {
  const h = harness();
  const count = 101;
  const rows = bulkInsert(h, count, index => {
    const issuedAt = NOW - 30_000 - index;
    const approvalAt = index % 3 === 0 ? NOW - 20_000 - index : null;
    return {
      request_id: `req-order-${String(index).padStart(3, '0')}`,
      device_id: 'dev-1',
      binding: 'binding-1',
      generation: 1,
      state: index % 2 === 0 ? 'pending' : 'approved',
      approval_state: 'approved',
      approver_key: approverKey(),
      issued_at: issuedAt,
      approval_at: approvalAt,
      updated_at: NOW - 1_000 + index,
      expires_at: NOW + 120_000,
    };
  });
  const expected = [...rows].sort(compareHistoryDesc).map(row => row.request_id);
  const updatedAtOrder = [...rows]
    .sort((a, b) => b.updated_at - a.updated_at ||
      b.issued_at - a.issued_at ||
      (a.request_id === b.request_id ? 0 : (a.request_id < b.request_id ? 1 : -1)))
    .map(row => row.request_id);
  assert.notDeepEqual(expected.slice(0, 100), updatedAtOrder.slice(0, 100));

  const ctx = h.ctx('approver-1');
  const first = approval(ctx, 'approval.list', {});
  const firstActive = activeHistory(first);
  assert.equal(firstActive.length, 100);
  assert.deepEqual(firstActive.map(item => item.requestId), expected.slice(0, 100));
  assert.equal(first.nextHistoryAfter, expected[99]);

  const second = approval(ctx, 'approval.list', { historyAfter: first.nextHistoryAfter });
  const secondActive = activeHistory(second);
  assert.deepEqual(secondActive.map(item => item.requestId), expected.slice(100));
  assert.equal(second.nextHistoryAfter ?? null, null);
  const combined = [...firstActive, ...secondActive].map(item => item.requestId);
  assert.equal(new Set(combined).size, count);
  assert.deepEqual([...combined].sort(), [...expected].sort());
});
