import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import {
  connections,
  decideConnection,
  deviceConsent,
  pendingConnections,
  reconcileConnectionSessions,
  revokeApproval,
} from './connections.mjs';
import { ingestTelemetry, telemetry } from './telemetry.mjs';

const APP_URL = 'https://app.example.test/console';
const WEB_URL = 'https://web.example.test/portal';
const previousAppUrl = process.env.RETE_CONSOLE_APP_URL;
const previousWebUrl = process.env.RETE_CONSOLE_WEB_URL;
process.env.RETE_CONSOLE_APP_URL = APP_URL;
process.env.RETE_CONSOLE_WEB_URL = WEB_URL;

after(() => {
  if (previousAppUrl === undefined) delete process.env.RETE_CONSOLE_APP_URL;
  else process.env.RETE_CONSOLE_APP_URL = previousAppUrl;
  if (previousWebUrl === undefined) delete process.env.RETE_CONSOLE_WEB_URL;
  else process.env.RETE_CONSOLE_WEB_URL = previousWebUrl;
});

function denied() {
  const error = new Error('forbidden');
  error.status = 403;
  error.code = 'forbidden';
  return error;
}

function permissions(overrides = {}) {
  return {
    desktop: true,
    virtualDisplay: false,
    window: false,
    terminal: true,
    fileTransfer: false,
    privacy: false,
    requireOtp: false,
    ...overrides,
  };
}

function harness(db = new DatabaseSync(':memory:')) {
  const config = { organization: { id: 'org-1', label: 'Org' } };
  const adminMember = { id: 'admin-1', role: 'admin' };
  const approverMember = { id: 'admin-2', role: 'admin' };
  const viewerMember = { id: 'viewer-1', role: 'viewer' };
  const auditEvents = [];
  const audit = (event, target, summary) => {
    auditEvents.push({ event, target, summary });
  };
  const fingerprint = 'f'.repeat(64);
  const device = {
    id: 'dev-1',
    name: 'Lobby Mac',
    site: 'HQ',
    group: 'Ops',
    generation: 1,
    binding: 'binding-a',
    sequence: 1,
    hasReport: true,
    suspended: false,
    fingerprint,
  };
  const devices = new Map([[device.id, device]]);
  const registry = {
    consoleDevice(member, id) {
      const found = devices.get(id);
      if (!found) throw denied();
      return { ...found };
    },
    consoleBinding(id, generation, fp) {
      const found = devices.get(id);
      if (!found || found.generation !== generation || found.fingerprint !== fp) {
        throw denied();
      }
      return { ...found };
    },
    me(member) {
      return { ...member };
    },
  };
  const identities = {
    admin: {
      member: adminMember,
      actorKey: '1'.repeat(64),
      sessionRevision: 'session-rev-1',
    },
    approver: {
      member: approverMember,
      actorKey: '3'.repeat(64),
      sessionRevision: 'session-rev-approver',
    },
    viewer: {
      member: viewerMember,
      actorKey: '2'.repeat(64),
      sessionRevision: 'session-rev-viewer',
    },
  };
  const h = {
    db,
    config,
    adminMember,
    approverMember,
    viewerMember,
    auditEvents,
    fingerprint,
    device,
    devices,
    registry,
    now: 1_700_000_000_000,
    policyVersion: 0,
  };
  h.ctx = (who = 'admin', at = h.now) => {
    const identity = identities[who] ?? identities.admin;
    const admin = who !== 'viewer';
    const member = identity.member;
    return {
      db,
      member,
      session: registry.me(member),
      registry,
      config,
      sessionRevision: identity.sessionRevision,
      now: at,
      admin,
      actorKey: identity.actorKey,
      audit,
      requireAdmin() {
        if (!admin) throw denied();
      },
    };
  };
  h.env = () => ({ db, registry, config, now: h.now, audit });
  h.connect = (action, payload, who = 'admin') => connections(h.ctx(who), action, payload);
  h.consent = (body, fp = fingerprint) => deviceConsent(h.env(), body, fp);
  h.decide = (requestId, allow, who = 'approver') =>
    decideConnection(h.ctx(who), { requestId, allow });
  h.pending = (who = 'admin') => pendingConnections(h.ctx(who));
  return h;
}

function seedDevice(h, policy, observedAt = h.now) {
  const environment = { db: h.db, registry: h.registry, config: h.config, now: h.now };
  const base = {
    id: h.device.id,
    generation: h.device.generation,
    observedAt,
    disk: { totalBytes: 100_000, freeBytes: 50_000 },
    route: 'direct',
    rttMs: 12,
    pairing: 'paired',
    auth: 'verified',
    error: null,
  };
  ingestTelemetry(environment, {
    ...base,
    sequence: h.device.sequence,
    appliedVersion: 0,
  }, h.fingerprint);
  telemetry(h.ctx(), 'telemetry.permissions', {
    id: h.device.id,
    generation: h.device.generation,
    version: 0,
    permissions: policy,
  });
  h.device.sequence += 1;
  ingestTelemetry(environment, {
    ...base,
    sequence: h.device.sequence,
    appliedVersion: 1,
  }, h.fingerprint);
  h.policyVersion = 1;
}

function updatePolicy(h, policy, observedAt = h.now) {
  const environment = { db: h.db, registry: h.registry, config: h.config, now: h.now };
  telemetry(h.ctx(), 'telemetry.permissions', {
    id: h.device.id,
    generation: h.device.generation,
    version: h.policyVersion,
    permissions: policy,
  });
  h.policyVersion += 1;
  h.device.sequence += 1;
  ingestTelemetry(environment, {
    id: h.device.id,
    generation: h.device.generation,
    sequence: h.device.sequence,
    observedAt,
    disk: { totalBytes: 100_000, freeBytes: 50_000 },
    route: 'direct',
    rttMs: 12,
    pairing: 'paired',
    auth: 'verified',
    error: null,
    appliedVersion: h.policyVersion,
  }, h.fingerprint);
}

function reportDevice(h, appliedVersion, observedAt = h.now) {
  const environment = { db: h.db, registry: h.registry, config: h.config, now: h.now };
  h.device.sequence += 1;
  ingestTelemetry(environment, {
    id: h.device.id,
    generation: h.device.generation,
    sequence: h.device.sequence,
    observedAt,
    disk: { totalBytes: 100_000, freeBytes: 50_000 },
    route: 'direct',
    rttMs: 12,
    pairing: 'paired',
    auth: 'verified',
    error: null,
    appliedVersion,
  }, h.fingerprint);
}

function publishPolicyWithoutApply(h, policy, observedAt = h.now) {
  telemetry(h.ctx(), 'telemetry.permissions', {
    id: h.device.id,
    generation: h.device.generation,
    version: h.policyVersion,
    permissions: policy,
  });
  h.policyVersion += 1;
  reportDevice(h, h.policyVersion - 1, observedAt);
}

function requestConnection(h, overrides = {}) {
  return h.connect('connection.request', {
    id: h.device.id,
    generation: h.device.generation,
    mode: 'desktop',
    client: 'app',
    ...overrides,
  });
}

function pollBody(h) {
  return {
    action: 'poll',
    id: h.device.id,
    generation: h.device.generation,
    sequence: h.device.sequence,
  };
}

function consentBody(h, action, requestId) {
  return {
    action,
    id: h.device.id,
    generation: h.device.generation,
    sequence: h.device.sequence,
    requestId,
  };
}

function fails(status, code) {
  return error => error?.status === status && error?.code === code;
}

function thrown(fn) {
  try {
    fn();
  } catch (error) {
    return error;
  }
  assert.fail('expected function to throw');
}

test('list scopes devices and full handoff is single-use and audited', () => {
  const h = harness();
  seedDevice(h, permissions());
  const listed = h.connect('connection.list', {});
  assert.equal(listed.items.length, 1);
  assert.deepEqual(listed.items[0], {
    id: 'dev-1',
    name: 'Lobby Mac',
    site: 'HQ',
    group: 'Ops',
    generation: 1,
    desktop: true,
    terminal: true,
    requireOtp: false,
    auth: 'verified',
    route: 'direct',
  });
  assert.deepEqual(listed.destinations, { app: APP_URL, web: WEB_URL });

  const request = requestConnection(h, { client: 'web', mode: 'terminal' });
  assert.equal(request.state, 'pending');
  assert.equal(request.reason, null);
  assert.equal(request.issuedAt, h.now);
  assert.equal(request.expiresAt, h.now + 120_000);
  assert.equal(h.connect('connection.status', { requestId: request.requestId }).state, 'pending');
  const pending = h.pending();
  assert.equal(pending.length, 1);
  assert.equal(pending.items.length, 1);
  assert.equal(pending[0].requestId, request.requestId);

  const poll = h.consent(pollBody(h));
  assert.equal(poll.items.length, 1);
  assert.deepEqual(Object.keys(poll.items[0]), [
    'requestId', 'mode', 'client', 'issuedAt', 'expiresAt',
  ]);

  const allowed = h.consent(consentBody(h, 'allow', request.requestId));
  assert.deepEqual(allowed, {
    requestId: request.requestId,
    state: 'pending',
    outcome: 'allowed',
  });
  const approved = h.decide(request.requestId, true);
  assert.equal(approved.state, 'approved');
  assert.equal(h.connect('connection.status', { requestId: request.requestId }).state, 'approved');

  const savedApp = process.env.RETE_CONSOLE_APP_URL;
  const savedWeb = process.env.RETE_CONSOLE_WEB_URL;
  delete process.env.RETE_CONSOLE_APP_URL;
  delete process.env.RETE_CONSOLE_WEB_URL;
  try {
    assert.throws(() => h.connect('connection.open', { requestId: request.requestId }),
      fails(503, 'destination-unavailable'));
  } finally {
    process.env.RETE_CONSOLE_APP_URL = savedApp;
    process.env.RETE_CONSOLE_WEB_URL = savedWeb;
  }
  assert.equal(h.connect('connection.status', { requestId: request.requestId }).state, 'approved');

  const opened = h.connect('connection.open', { requestId: request.requestId });
  assert.equal(opened.origin, WEB_URL);
  assert.equal(opened.request.state, 'approved');
  assert.equal(opened.request.client, 'web');
  assert.throws(() => h.connect('connection.open', { requestId: request.requestId }),
    fails(409, 'already-opened'));

  const released = h.connect('connection.release', { requestId: request.requestId });
  assert.equal(released.state, 'released');
  assert.equal(h.connect('connection.release', { requestId: request.requestId }).state, 'released');
  assert.equal(h.connect('connection.status', { requestId: request.requestId }).state, 'released');

  const events = h.auditEvents.filter(entry => entry.event.startsWith('connection.'));
  for (const event of [
    'connection.requested',
    'connection.consent.allowed',
    'connection.approved',
    'connection.opened',
    'connection.released',
  ]) {
    assert.ok(events.some(entry => entry.event === event), `missing ${event}`);
  }
  for (const entry of events) {
    assert.equal(typeof entry.target, 'string');
    assert.equal(typeof entry.summary, 'string');
    assert.ok(!entry.summary.includes(h.fingerprint));
  }
  const stored = h.db.prepare(
    'SELECT * FROM console_connection_request WHERE request_id = ?',
  ).get(request.requestId);
  assert.ok(!Object.keys(stored).includes('session_revision'));
});

test('expiry is enforced and stale telemetry is excluded', () => {
  const h = harness();
  seedDevice(h, permissions());
  const request = requestConnection(h);
  h.now = request.issuedAt + 120_000;
  assert.equal(h.connect('connection.status', { requestId: request.requestId }).state, 'expired');
  assert.throws(() => h.connect('connection.open', { requestId: request.requestId }),
    fails(409, 'expired'));
  assert.throws(() => h.consent(consentBody(h, 'allow', request.requestId)),
    fails(409, 'expired'));
  h.now += 300_001;
  assert.deepEqual(h.connect('connection.list', {}).items, []);
});

test('telemetry that goes stale just after a request blocks host allow', () => {
  const h = harness();
  const base = h.now;
  seedDevice(h, permissions(), base - 299_000);
  const request = requestConnection(h);
  h.now = base + 2_000;
  assert.throws(() => h.consent(consentBody(h, 'allow', request.requestId)),
    fails(409, 'stale-telemetry'));
  assert.equal(h.connect('connection.status', { requestId: request.requestId }).state, 'pending');
});

test('viewer and non-admin operators are refused connection actions', () => {
  const h = harness();
  seedDevice(h, permissions());
  const request = requestConnection(h);
  const viewer = h.ctx('viewer');
  assert.throws(() => connections(viewer, 'connection.list', {}), fails(403, 'forbidden'));
  assert.throws(() => connections(viewer, 'connection.request', {
    id: h.device.id,
    generation: 1,
    mode: 'desktop',
    client: 'app',
  }), fails(403, 'forbidden'));
  assert.throws(() => connections(viewer, 'connection.status', { requestId: request.requestId }),
    fails(403, 'forbidden'));
  assert.throws(() => connections(viewer, 'connection.cancel', { requestId: request.requestId }),
    fails(403, 'forbidden'));
  assert.throws(() => connections(viewer, 'connection.open', { requestId: request.requestId }),
    fails(403, 'forbidden'));
  assert.throws(() => connections(viewer, 'connection.release', { requestId: request.requestId }),
    fails(403, 'forbidden'));
  assert.throws(() => decideConnection(viewer, { requestId: request.requestId, allow: true }),
    fails(403, 'forbidden'));
  assert.throws(() => pendingConnections(viewer), fails(403, 'forbidden'));
});

test('operator identity is immutable for request access', () => {
  const h = harness();
  seedDevice(h, permissions());
  const request = requestConnection(h);
  const otherAdmin = { ...h.ctx(), actorKey: '3'.repeat(64) };
  assert.throws(() => connections(otherAdmin, 'connection.status', {
    requestId: request.requestId,
  }), fails(403, 'forbidden'));
  assert.throws(() => connections(otherAdmin, 'connection.cancel', {
    requestId: request.requestId,
  }), fails(403, 'forbidden'));
  const decided = decideConnection(otherAdmin, { requestId: request.requestId, allow: true });
  assert.equal(decided.state, 'pending');
  assert.equal(h.connect('connection.status', { requestId: request.requestId }).state, 'pending');
});

test('suspended devices are excluded and active requests revoked', () => {
  const h = harness();
  seedDevice(h, permissions());
  const request = requestConnection(h);
  assert.equal(h.pending().length, 1);
  h.device.suspended = true;
  assert.equal(h.pending().length, 0);
  assert.equal(h.connect('connection.status', { requestId: request.requestId }).reason, 'suspended');
  assert.equal(h.connect('connection.status', { requestId: request.requestId }).state, 'revoked');
  assert.throws(() => h.consent(consentBody(h, 'allow', request.requestId)),
    fails(409, 'suspended'));
  assert.deepEqual(h.connect('connection.list', {}).items, []);
});

test('moved device binding revokes the request and old host cannot allow it', () => {
  const h = harness();
  seedDevice(h, permissions());
  const request = requestConnection(h);
  h.device.binding = 'binding-b';
  assert.throws(() => h.consent(consentBody(h, 'allow', request.requestId)),
    fails(403, 'forbidden'));
  const status = h.connect('connection.status', { requestId: request.requestId });
  assert.equal(status.state, 'revoked');
  assert.equal(status.reason, 'identity-changed');
  assert.deepEqual(h.consent(pollBody(h)).items, []);
  assert.ok(h.auditEvents.some(entry => entry.event === 'connection.revoked' &&
    entry.summary.includes('identity-changed')));
});

test('requireOtp host allow needs the independent admin grant first', () => {
  const h = harness();
  seedDevice(h, permissions({ requireOtp: true }));
  const request = requestConnection(h);
  assert.throws(() => h.consent(consentBody(h, 'allow', request.requestId)),
    fails(409, 'approval-required'));
  assert.equal(h.connect('connection.status', { requestId: request.requestId }).state, 'pending');
  assert.equal(h.decide(request.requestId, true).state, 'pending');
  assert.equal(h.pending().length, 0);
  assert.throws(() => h.decide(request.requestId, true), fails(409, 'not-pending'));
  const allowed = h.consent(consentBody(h, 'allow', request.requestId));
  assert.deepEqual(allowed, {
    requestId: request.requestId,
    state: 'approved',
    outcome: 'allowed',
  });
  const opened = h.connect('connection.open', { requestId: request.requestId });
  assert.equal(opened.origin, APP_URL);
});

test('policy changes are rechecked at host allow and open', () => {
  const h = harness();
  seedDevice(h, permissions());
  const first = requestConnection(h);
  updatePolicy(h, permissions({ desktop: false }));
  assert.throws(() => h.consent(consentBody(h, 'allow', first.requestId)),
    fails(409, 'permission-required'));
  const second = requestConnection(h, { mode: 'terminal' });
  h.consent(consentBody(h, 'allow', second.requestId));
  h.decide(second.requestId, true);
  updatePolicy(h, permissions({ terminal: false }));
  const error = thrown(() => h.connect('connection.open', { requestId: second.requestId }));
  assert.ok(fails(409, 'revoked')(error));
  assert.equal(error.terminalAction, 'revoked');
  const revoked = h.connect('connection.status', { requestId: second.requestId });
  assert.equal(revoked.state, 'revoked');
  assert.equal(revoked.reason, 'permissions-changed');

  const third = requestConnection(h, { mode: 'desktop' });
  h.consent(consentBody(h, 'allow', third.requestId));
  h.decide(third.requestId, true);
  const opened = h.connect('connection.open', { requestId: third.requestId });
  assert.equal(opened.origin, APP_URL);
});

test('decisions, cancellation, denial, release and host revoke transitions', () => {
  const h = harness();
  seedDevice(h, permissions());

  const rejectedByAdmin = requestConnection(h);
  assert.equal(h.decide(rejectedByAdmin.requestId, false).state, 'rejected');
  assert.throws(() => h.decide(rejectedByAdmin.requestId, false), fails(409, 'not-pending'));
  assert.throws(() => h.consent(consentBody(h, 'allow', rejectedByAdmin.requestId)),
    fails(409, 'invalid-state'));

  const deniedByHost = requestConnection(h);
  assert.deepEqual(h.consent(consentBody(h, 'deny', deniedByHost.requestId)), {
    requestId: deniedByHost.requestId,
    state: 'rejected',
    outcome: 'denied',
  });
  assert.equal(h.connect('connection.status', { requestId: deniedByHost.requestId }).reason,
    'host-denied');

  const cancelled = requestConnection(h);
  assert.equal(h.connect('connection.cancel', { requestId: cancelled.requestId }).state,
    'cancelled');
  assert.equal(h.connect('connection.cancel', { requestId: cancelled.requestId }).state,
    'cancelled');

  const releasedByCancel = requestConnection(h);
  h.consent(consentBody(h, 'allow', releasedByCancel.requestId));
  h.decide(releasedByCancel.requestId, true);
  h.connect('connection.open', { requestId: releasedByCancel.requestId });
  assert.equal(h.connect('connection.cancel', { requestId: releasedByCancel.requestId }).state,
    'released');

  const revokedByHost = requestConnection(h);
  h.consent(consentBody(h, 'allow', revokedByHost.requestId));
  h.decide(revokedByHost.requestId, true);
  h.connect('connection.open', { requestId: revokedByHost.requestId });
  assert.deepEqual(h.consent(consentBody(h, 'revoke', revokedByHost.requestId)), {
    requestId: revokedByHost.requestId,
    state: 'revoked',
    outcome: 'revoked',
  });
  assert.equal(h.connect('connection.status', { requestId: revokedByHost.requestId }).reason,
    'host-revoked');
});

test('consent shape, fingerprint, sequence and device ownership are validated', () => {
  const h = harness();
  seedDevice(h, permissions());
  const request = requestConnection(h);
  assert.throws(() => h.consent(pollBody(h), 'b'.repeat(64)), fails(403, 'forbidden'));
  assert.throws(() => h.consent({ ...pollBody(h), sequence: 1 }), fails(409, 'stale-sequence'));
  assert.throws(() => h.consent({ ...pollBody(h), sequence: 9 }), fails(409, 'sequence-mismatch'));
  assert.throws(() => h.consent({ ...pollBody(h), extra: true }), fails(400, 'invalid-payload'));
  assert.throws(() => deviceConsent(h.env(), {
    action: 'allow',
    id: h.device.id,
    generation: 1,
    sequence: h.device.sequence,
  }, h.fingerprint), fails(400, 'invalid-payload'));

  const second = {
    id: 'dev-2',
    name: 'Second Mac',
    site: 'HQ',
    group: null,
    generation: 1,
    binding: 'binding-2',
    sequence: 1,
    hasReport: true,
    suspended: false,
    fingerprint: h.fingerprint,
  };
  h.devices.set(second.id, second);
  assert.throws(() => h.consent({
    action: 'allow',
    id: second.id,
    generation: second.generation,
    sequence: second.sequence,
    requestId: request.requestId,
  }), fails(403, 'forbidden'));
});

test('views expose normalized consent and approval statuses', () => {
  const h = harness();
  seedDevice(h, permissions());

  const pending = requestConnection(h);
  assert.equal(pending.consent, 'pending');
  assert.equal(pending.approval, 'pending');
  assert.equal(h.connect('connection.status', { requestId: pending.requestId }).consent,
    'pending');
  assert.equal(h.pending()[0].approval, 'pending');

  h.consent(consentBody(h, 'allow', pending.requestId));
  const allowed = h.connect('connection.status', { requestId: pending.requestId });
  assert.equal(allowed.consent, 'allowed');
  assert.equal(allowed.approval, 'pending');
  const approved = h.decide(pending.requestId, true);
  assert.equal(approved.consent, 'allowed');
  assert.equal(approved.approval, 'approved');

  const denied = requestConnection(h);
  h.consent(consentBody(h, 'deny', denied.requestId));
  const deniedView = h.connect('connection.status', { requestId: denied.requestId });
  assert.equal(deniedView.consent, 'denied');
  assert.equal(deniedView.approval, 'pending');

  const rejected = requestConnection(h);
  const rejectedView = h.decide(rejected.requestId, false);
  assert.equal(rejectedView.consent, 'pending');
  assert.equal(rejectedView.approval, 'rejected');

  const revoked = requestConnection(h);
  h.consent(consentBody(h, 'allow', revoked.requestId));
  h.consent(consentBody(h, 'revoke', revoked.requestId));
  const revokedView = h.connect('connection.status', { requestId: revoked.requestId });
  assert.equal(revokedView.consent, 'revoked');
  assert.equal(revokedView.approval, 'pending');
});

test('operator approval requires a different admin and denies self approval', () => {
  const h = harness();
  seedDevice(h, permissions());
  const request = requestConnection(h);

  assert.throws(() => h.decide(request.requestId, true, 'admin'), fails(403, 'forbidden'));
  assert.throws(() => h.decide(request.requestId, false, 'admin'), fails(403, 'forbidden'));
  let view = h.connect('connection.status', { requestId: request.requestId });
  assert.equal(view.state, 'pending');
  assert.equal(view.approval, 'pending');

  h.consent(consentBody(h, 'allow', request.requestId));
  assert.throws(() => h.decide(request.requestId, true, 'admin'), fails(403, 'forbidden'));
  assert.throws(() => h.decide(request.requestId, false, 'admin'), fails(403, 'forbidden'));
  view = h.connect('connection.status', { requestId: request.requestId });
  assert.equal(view.state, 'pending');
  assert.equal(view.consent, 'allowed');
  assert.equal(view.approval, 'pending');

  const approved = h.decide(request.requestId, true);
  assert.equal(approved.state, 'approved');
  assert.equal(approved.approval, 'approved');
});

test('session revision hash owns status cancel open per operator without exposing revisions', () => {
  const h = harness();
  seedDevice(h, permissions());
  const request = requestConnection(h);
  const stored = h.db.prepare(
    'SELECT * FROM console_connection_request WHERE request_id = ?',
  ).get(request.requestId);
  const firstHash = createHash('sha256').update('session-rev-1').digest('hex');
  assert.equal(stored.session_revision_hash, firstHash);
  assert.ok(!Object.keys(stored).includes('session_revision'));
  assert.ok(!Object.values(stored).join('\n').includes('session-rev-1'));
  assert.ok(!JSON.stringify(request).includes('session-rev-1'));
  assert.ok(!JSON.stringify(request).includes(firstHash));

  h.consent(consentBody(h, 'allow', request.requestId));
  h.decide(request.requestId, true);

  const freshCtx = { ...h.ctx('admin'), sessionRevision: 'session-rev-2' };
  const statusError = thrown(() => connections(freshCtx, 'connection.status', {
    requestId: request.requestId,
  }));
  assert.ok(fails(403, 'forbidden')(statusError));
  assert.equal(Object.hasOwn(statusError, 'terminalAction'), false);
  assert.throws(() => connections(freshCtx, 'connection.cancel', {
    requestId: request.requestId,
  }), fails(403, 'forbidden'));
  assert.throws(() => connections(freshCtx, 'connection.open', {
    requestId: request.requestId,
  }), fails(403, 'forbidden'));
  assert.equal(h.connect('connection.status', { requestId: request.requestId }).state, 'approved');

  const freshRequest = connections(freshCtx, 'connection.request', {
    id: h.device.id,
    generation: h.device.generation,
    mode: 'desktop',
    client: 'app',
  });
  assert.equal(freshRequest.state, 'pending');
  assert.notEqual(freshRequest.requestId, request.requestId);
  const freshStored = h.db.prepare(
    'SELECT * FROM console_connection_request WHERE request_id = ?',
  ).get(freshRequest.requestId);
  assert.equal(freshStored.session_revision_hash,
    createHash('sha256').update('session-rev-2').digest('hex'));
  assert.ok(!Object.values(freshStored).join('\n').includes('session-rev-2'));

  const opened = h.connect('connection.open', { requestId: request.requestId });
  assert.equal(opened.origin, APP_URL);
  for (const entry of h.auditEvents) {
    assert.ok(!entry.summary.includes('session-rev-1'));
    assert.ok(!entry.summary.includes('session-rev-2'));
    assert.ok(!entry.summary.includes(firstHash));
  }
});

test('policy version changes revoke consent before approval and when missing', () => {
  const h = harness();
  seedDevice(h, permissions());

  const first = requestConnection(h);
  h.consent(consentBody(h, 'allow', first.requestId));
  updatePolicy(h, permissions({ privacy: true }));
  const approvalError = thrown(() => h.decide(first.requestId, true));
  assert.ok(fails(409, 'revoked')(approvalError));
  assert.equal(approvalError.terminalAction, 'revoked');
  const firstView = h.connect('connection.status', { requestId: first.requestId });
  assert.equal(firstView.state, 'revoked');
  assert.equal(firstView.reason, 'permissions-changed');

  const second = requestConnection(h);
  h.consent(consentBody(h, 'allow', second.requestId));
  assert.equal(h.connect('connection.status', { requestId: second.requestId }).state, 'pending');
  h.db.prepare(
    'UPDATE console_connection_request SET consent_policy_version = NULL WHERE request_id = ?',
  ).run(second.requestId);
  const missingView = h.connect('connection.status', { requestId: second.requestId });
  assert.equal(missingView.state, 'revoked');
  assert.equal(missingView.reason, 'permissions-changed');

  const third = requestConnection(h);
  h.consent(consentBody(h, 'allow', third.requestId));
  h.db.prepare(
    'UPDATE console_connection_request SET consent_policy_version = NULL WHERE request_id = ?',
  ).run(third.requestId);
  const openError = thrown(() => h.connect('connection.open', { requestId: third.requestId }));
  assert.ok(fails(409, 'revoked')(openError));
  assert.equal(openError.terminalAction, 'revoked');

  const fourth = requestConnection(h);
  h.consent(consentBody(h, 'allow', fourth.requestId));
  h.decide(fourth.requestId, true);
  const opened = h.connect('connection.open', { requestId: fourth.requestId });
  assert.equal(opened.origin, APP_URL);
});

test('terminal transitions mark only actual audited transitions', () => {
  const h = harness();
  seedDevice(h, permissions());
  const expired = requestConnection(h);
  h.now = expired.issuedAt + 120_000;
  const expiredError = thrown(() => h.connect('connection.open', {
    requestId: expired.requestId,
  }));
  assert.ok(fails(409, 'expired')(expiredError));
  assert.equal(expiredError.terminalAction, 'expired');
  const expiredView = h.connect('connection.status', { requestId: expired.requestId });
  assert.equal(expiredView.state, 'expired');
  assert.equal(expiredView.reason, 'expired');
  const repeatedOpen = thrown(() => h.connect('connection.open', {
    requestId: expired.requestId,
  }));
  assert.ok(fails(409, 'expired')(repeatedOpen));
  assert.equal(Object.hasOwn(repeatedOpen, 'terminalAction'), false);

  const pending = requestConnection(h);
  const notApproved = thrown(() => h.connect('connection.open', {
    requestId: pending.requestId,
  }));
  assert.ok(fails(409, 'not-approved')(notApproved));
  assert.equal(Object.hasOwn(notApproved, 'terminalAction'), false);

  h.device.suspended = true;
  const suspended = thrown(() => h.connect('connection.open', {
    requestId: pending.requestId,
  }));
  assert.ok(fails(409, 'revoked')(suspended));
  assert.equal(suspended.terminalAction, 'revoked');
  const revokedView = h.connect('connection.status', { requestId: pending.requestId });
  assert.equal(revokedView.state, 'revoked');
  assert.equal(revokedView.reason, 'suspended');
});

test('list uses authorized device detail names and group labels safely', () => {
  const h = harness();
  seedDevice(h, permissions());
  h.device.name = h.device.id;
  h.registry.detail = (member, id) => {
    assert.equal(member.id, h.adminMember.id);
    return { device: { id, name: '  Studio Mac  ', group: { label: '  Design Ops  ' } } };
  };
  const listed = h.connect('connection.list', {});
  assert.equal(listed.items.length, 1);
  assert.equal(listed.items[0].name, 'Studio Mac');
  assert.equal(listed.items[0].group, 'Design Ops');

  h.registry.detail = () => ({
    device: {
      id: h.device.id,
      name: 'bad\u0000name',
      group: { label: 'g'.repeat(65) },
    },
  });
  const safe = h.connect('connection.list', {});
  assert.equal(safe.items[0].name, h.device.id);
  assert.equal(safe.items[0].group, 'Ops');
});

test('duplicate host allow rechecks changed policy and missing ledger version', () => {
  const h = harness();
  seedDevice(h, permissions());

  const fresh = requestConnection(h);
  const first = {
    requestId: fresh.requestId,
    state: 'pending',
    outcome: 'allowed',
  };
  assert.deepEqual(h.consent(consentBody(h, 'allow', fresh.requestId)), first);
  assert.deepEqual(h.consent(consentBody(h, 'allow', fresh.requestId)), first);
  assert.equal(h.auditEvents.filter(entry => entry.event === 'connection.revoked').length, 0);

  const changed = requestConnection(h);
  h.consent(consentBody(h, 'allow', changed.requestId));
  updatePolicy(h, permissions({ privacy: true }));
  const changedError = thrown(() => h.consent(consentBody(h, 'allow', changed.requestId)));
  assert.ok(fails(409, 'revoked')(changedError));
  assert.equal(changedError.terminalAction, 'revoked');
  const changedView = h.connect('connection.status', { requestId: changed.requestId });
  assert.equal(changedView.state, 'revoked');
  assert.equal(changedView.reason, 'permissions-changed');
  assert.ok(h.auditEvents.some(entry => entry.event === 'connection.revoked' &&
    entry.summary.includes(changed.requestId) &&
    entry.summary.includes('permissions-changed')));

  const missing = requestConnection(h);
  h.consent(consentBody(h, 'allow', missing.requestId));
  h.db.prepare(
    'UPDATE console_connection_request SET consent_policy_version = NULL WHERE request_id = ?',
  ).run(missing.requestId);
  const missingError = thrown(() => h.consent(consentBody(h, 'allow', missing.requestId)));
  assert.ok(fails(409, 'revoked')(missingError));
  assert.equal(missingError.terminalAction, 'revoked');
  const missingView = h.connect('connection.status', { requestId: missing.requestId });
  assert.equal(missingView.state, 'revoked');
  assert.equal(missingView.reason, 'permissions-changed');
});

test('policy application lag blocks duplicate allow and poll until telemetry applies', () => {
  const h = harness();
  seedDevice(h, permissions());
  const allowed = requestConnection(h);
  h.consent(consentBody(h, 'allow', allowed.requestId));
  const waiting = requestConnection(h);
  publishPolicyWithoutApply(h, permissions());
  assert.deepEqual(h.consent(pollBody(h)).items, []);

  const lagError = thrown(() => h.consent(consentBody(h, 'allow', allowed.requestId)));
  assert.ok(fails(409, 'policy-mismatch')(lagError));
  assert.equal(lagError.terminalAction, 'revoked');
  const lagView = h.connect('connection.status', { requestId: allowed.requestId });
  assert.equal(lagView.state, 'revoked');
  assert.equal(lagView.reason, 'permissions-changed');

  reportDevice(h, h.policyVersion);
  const resumed = h.consent(pollBody(h));
  assert.deepEqual(resumed.items.map(item => item.requestId), [waiting.requestId]);
});

test('repeated poll near expiry does not advertise expired entries', () => {
  const h = harness();
  seedDevice(h, permissions());
  const request = requestConnection(h);
  h.now = request.expiresAt - 1;
  assert.equal(h.consent(pollBody(h)).items.length, 1);
  assert.equal(h.consent(pollBody(h)).items.length, 1);
  assert.equal(h.auditEvents.filter(entry => entry.event === 'connection.expired').length, 0);

  h.now = request.expiresAt;
  assert.deepEqual(h.consent(pollBody(h)).items, []);
  assert.deepEqual(h.consent(pollBody(h)).items, []);
  assert.equal(h.auditEvents.filter(entry => entry.event === 'connection.expired').length, 1);
  const error = thrown(() => h.consent(consentBody(h, 'allow', request.requestId)));
  assert.ok(fails(409, 'expired')(error));
  assert.equal(Object.hasOwn(error, 'terminalAction'), false);
  assert.equal(h.connect('connection.status', { requestId: request.requestId }).state, 'expired');
});

test('pending queue refreshes stale consent and poll filters ineligible modes', () => {
  const h = harness();
  seedDevice(h, permissions());
  const terminalRequest = requestConnection(h, { mode: 'terminal' });
  const desktopRequest = requestConnection(h, { mode: 'desktop' });
  const allowed = requestConnection(h, { mode: 'desktop' });
  h.consent(consentBody(h, 'allow', allowed.requestId));
  assert.equal(h.pending().length, 3);

  updatePolicy(h, permissions({ terminal: false, privacy: true }));
  const pending = h.pending();
  assert.deepEqual(pending.map(item => item.requestId).sort(),
    [desktopRequest.requestId, terminalRequest.requestId].sort());
  assert.ok(!pending.some(item => item.requestId === allowed.requestId));
  const revokedView = h.connect('connection.status', { requestId: allowed.requestId });
  assert.equal(revokedView.state, 'revoked');
  assert.equal(revokedView.reason, 'permissions-changed');
  assert.ok(h.auditEvents.some(entry => entry.event === 'connection.revoked' &&
    entry.summary.includes(allowed.requestId) &&
    entry.summary.includes('permissions-changed')));

  const poll = h.consent(pollBody(h));
  assert.deepEqual(poll.items.map(item => item.requestId), [desktopRequest.requestId]);
});

test('pending queue revokes entries whose authorized device scope is gone', () => {
  const h = harness();
  seedDevice(h, permissions());
  const request = requestConnection(h);
  h.devices.delete(h.device.id);
  assert.equal(h.pending().length, 0);
  assert.ok(h.auditEvents.some(entry => entry.event === 'connection.revoked' &&
    entry.summary.includes(request.requestId) &&
    entry.summary.includes('scope-changed')));
});

test('revokeApproval requires the original approver and revokes the decision', () => {
  const h = harness();
  seedDevice(h, permissions());
  const request = requestConnection(h);
  h.consent(consentBody(h, 'allow', request.requestId));
  h.decide(request.requestId, true);

  assert.throws(() => revokeApproval(h.ctx('admin'), { requestId: request.requestId }),
    fails(403, 'forbidden'));
  const other = { ...h.ctx('admin'), actorKey: '4'.repeat(64) };
  assert.throws(() => revokeApproval(other, { requestId: request.requestId }),
    fails(403, 'forbidden'));
  assert.throws(() => revokeApproval(h.ctx('viewer'), { requestId: request.requestId }),
    fails(403, 'forbidden'));
  assert.throws(() => revokeApproval(h.ctx('approver'), {
    requestId: request.requestId,
    extra: true,
  }), fails(400, 'invalid-payload'));
  assert.equal(h.connect('connection.status', { requestId: request.requestId }).state, 'approved');

  const view = revokeApproval(h.ctx('approver'), { requestId: request.requestId });
  assert.equal(view.state, 'revoked');
  assert.equal(view.approval, 'approved');
  assert.equal(view.reason, 'approval-revoked');
  assert.ok(h.auditEvents.some(entry => entry.event === 'connection.revoked' &&
    entry.summary.includes(request.requestId) &&
    entry.summary.includes('approval-revoked')));
  assert.throws(() => revokeApproval(h.ctx('approver'), { requestId: request.requestId }),
    fails(409, 'not-approved'));
});

test('revokeApproval refuses expired requests without approval-revoked transition', () => {
  const h = harness();
  seedDevice(h, permissions());
  const request = requestConnection(h);
  h.consent(consentBody(h, 'allow', request.requestId));
  h.decide(request.requestId, true);
  h.now = request.expiresAt;
  const error = thrown(() =>
    revokeApproval(h.ctx('approver'), { requestId: request.requestId }));
  assert.ok(fails(409, 'expired')(error));
  assert.equal(error.terminalAction, 'expired');
  assert.equal(h.connect('connection.status', { requestId: request.requestId }).state, 'expired');
  assert.ok(h.auditEvents.some(entry => entry.event === 'connection.expired' &&
    entry.summary.includes(request.requestId)));
  assert.ok(!h.auditEvents.some(entry => entry.event === 'connection.revoked' &&
    entry.summary.includes('approval-revoked')));
});

test('revokeApproval rechecks current device binding and suspension', () => {
  const h = harness();
  seedDevice(h, permissions());
  const moved = requestConnection(h);
  h.consent(consentBody(h, 'allow', moved.requestId));
  h.decide(moved.requestId, true);
  h.device.binding = 'binding-b';
  const movedError = thrown(() =>
    revokeApproval(h.ctx('approver'), { requestId: moved.requestId }));
  assert.ok(fails(409, 'identity-changed')(movedError));
  assert.equal(movedError.terminalAction, 'revoked');
  assert.equal(h.connect('connection.status', { requestId: moved.requestId }).reason,
    'identity-changed');

  const second = harness();
  seedDevice(second, permissions());
  const suspended = requestConnection(second);
  second.consent(consentBody(second, 'allow', suspended.requestId));
  second.decide(suspended.requestId, true);
  second.device.suspended = true;
  const suspendedError = thrown(() =>
    revokeApproval(second.ctx('approver'), { requestId: suspended.requestId }));
  assert.ok(fails(409, 'suspended')(suspendedError));
  assert.equal(suspendedError.terminalAction, 'revoked');
  assert.equal(second.connect('connection.status', { requestId: suspended.requestId }).reason,
    'suspended');
});

test('session reconciliation is a no-op before the connection table exists', () => {
  const db = new DatabaseSync(':memory:');
  let calls = 0;
  const result = reconcileConnectionSessions({
    db,
    config: { organization: { id: 'org-1' } },
    now: 1_700_000_000_000,
    audit: () => assert.fail('no audit expected for a no-op'),
    isActive: () => { calls += 1; return true; },
  });
  assert.deepEqual(result, { expired: 0, revoked: 0 });
  assert.equal(calls, 0);
});

test('session reconciliation expires first and revokes inactive or invalid bindings', () => {
  const h = harness();
  seedDevice(h, permissions());
  const setHash = (requestId, value) => {
    h.db.prepare(
      'UPDATE console_connection_request SET session_revision_hash = ? WHERE request_id = ?',
    ).run(value, requestId);
  };
  const storedRow = requestId => h.db.prepare(
    'SELECT state, reason, opened_at FROM console_connection_request WHERE request_id = ?',
  ).get(requestId);
  const activeHash = 'a'.repeat(64);
  const inactiveHash = 'b'.repeat(64);
  const active = requestConnection(h);
  setHash(active.requestId, activeHash);
  const inactive = requestConnection(h);
  setHash(inactive.requestId, inactiveHash);
  const missing = requestConnection(h);
  setHash(missing.requestId, null);
  const invalid = requestConnection(h);
  setHash(invalid.requestId, 'not-a-session-hash');

  const opened = requestConnection(h);
  h.consent(consentBody(h, 'allow', opened.requestId));
  h.decide(opened.requestId, true);
  h.connect('connection.open', { requestId: opened.requestId });
  setHash(opened.requestId, activeHash);

  const seen = [];
  const reconcile = () => reconcileConnectionSessions({
    db: h.db,
    config: h.config,
    now: h.now,
    audit: (event, target, summary) => h.auditEvents.push({ event, target, summary }),
    isActive: (hash) => {
      seen.push(hash);
      if (hash === activeHash) return true;
      if (hash === inactiveHash) return false;
      throw new Error('unexpected hash');
    },
  });
  const result = reconcile();
  assert.deepEqual(result, { expired: 0, revoked: 3 });
  assert.deepEqual(Object.keys(result).sort(), ['expired', 'revoked']);
  assert.deepEqual(seen.sort(), [activeHash, activeHash, inactiveHash].sort());
  assert.equal(storedRow(active.requestId).state, 'pending');
  assert.equal(storedRow(opened.requestId).state, 'approved');
  assert.notEqual(storedRow(opened.requestId).opened_at, null);
  for (const request of [inactive, missing, invalid]) {
    const stored = storedRow(request.requestId);
    assert.equal(stored.state, 'revoked');
    assert.equal(stored.reason, 'session-invalid');
  }
  const revokedEvents = h.auditEvents.filter(entry => entry.event === 'connection.revoked');
  assert.equal(revokedEvents.length, 3);
  for (const entry of revokedEvents) {
    assert.ok(entry.summary.includes('session-invalid'));
    assert.ok(!entry.summary.includes(activeHash));
    assert.ok(!entry.summary.includes(inactiveHash));
  }

  const openedExpiring = requestConnection(h);
  h.consent(consentBody(h, 'allow', openedExpiring.requestId));
  h.decide(openedExpiring.requestId, true);
  h.connect('connection.open', { requestId: openedExpiring.requestId });
  setHash(openedExpiring.requestId, inactiveHash);
  h.now = openedExpiring.expiresAt;
  assert.deepEqual(reconcile(), { expired: 3, revoked: 0 });
  const expiredStored = storedRow(openedExpiring.requestId);
  assert.equal(expiredStored.state, 'expired');
  assert.equal(expiredStored.reason, 'expired');
  assert.equal(storedRow(opened.requestId).state, 'expired');
  const expiredEvents = h.auditEvents.filter(entry => entry.event === 'connection.expired');
  assert.equal(expiredEvents.length, 3);

  const throwingHash = 'c'.repeat(64);
  const throwing = requestConnection(h);
  setHash(throwing.requestId, throwingHash);
  const resultError = reconcileConnectionSessions({
    db: h.db,
    config: h.config,
    now: h.now,
    audit: (event, target, summary) => h.auditEvents.push({ event, target, summary }),
    isActive: () => { throw new Error('session store unavailable'); },
  });
  assert.deepEqual(resultError, { expired: 0, revoked: 1 });
  const throwingStored = storedRow(throwing.requestId);
  assert.equal(throwingStored.state, 'revoked');
  assert.equal(throwingStored.reason, 'session-invalid');
});

test('opened handoffs expire at the handoff TTL for status and host poll', () => {
  const h = harness();
  seedDevice(h, permissions());
  const request = requestConnection(h);
  h.consent(consentBody(h, 'allow', request.requestId));
  h.decide(request.requestId, true);
  h.connect('connection.open', { requestId: request.requestId });
  h.now = request.expiresAt;
  const status = h.connect('connection.status', { requestId: request.requestId });
  assert.equal(status.state, 'expired');
  assert.equal(status.reason, 'expired');

  const second = harness();
  seedDevice(second, permissions());
  const opened = requestConnection(second);
  second.consent(consentBody(second, 'allow', opened.requestId));
  second.decide(opened.requestId, true);
  second.connect('connection.open', { requestId: opened.requestId });
  second.now = opened.expiresAt;
  assert.deepEqual(second.consent(pollBody(second)).items, []);
  const stored = second.db.prepare(
    'SELECT state, reason FROM console_connection_request WHERE request_id = ?',
  ).get(opened.requestId);
  assert.deepEqual({ ...stored }, { state: 'expired', reason: 'expired' });
});

test('stale host revoke expires first and reports truthful terminal states', () => {
  const h = harness();
  seedDevice(h, permissions());
  const expired = requestConnection(h);
  h.now = expired.expiresAt;
  const expiredError = thrown(() => h.consent(consentBody(h, 'revoke', expired.requestId)));
  assert.ok(fails(409, 'expired')(expiredError));
  assert.equal(expiredError.terminalAction, 'expired');
  assert.equal(h.connect('connection.status', { requestId: expired.requestId }).state, 'expired');
  const repeated = thrown(() => h.consent(consentBody(h, 'revoke', expired.requestId)));
  assert.ok(fails(409, 'expired')(repeated));
  assert.equal(Object.hasOwn(repeated, 'terminalAction'), false);

  const cancelled = requestConnection(h);
  assert.equal(h.connect('connection.cancel', { requestId: cancelled.requestId }).state,
    'cancelled');
  assert.deepEqual(h.consent(consentBody(h, 'revoke', cancelled.requestId)), {
    requestId: cancelled.requestId,
    state: 'cancelled',
    outcome: 'cancelled',
  });

  const rejected = requestConnection(h);
  h.decide(rejected.requestId, false);
  assert.deepEqual(h.consent(consentBody(h, 'revoke', rejected.requestId)), {
    requestId: rejected.requestId,
    state: 'rejected',
    outcome: 'rejected',
  });
  assert.equal(h.auditEvents.filter(entry => entry.event === 'connection.consent.revoked').length, 0);

  const revoked = requestConnection(h);
  assert.deepEqual(h.consent(consentBody(h, 'revoke', revoked.requestId)), {
    requestId: revoked.requestId,
    state: 'revoked',
    outcome: 'revoked',
  });
  assert.equal(h.auditEvents.filter(entry => entry.event === 'connection.consent.revoked').length, 1);
  assert.equal(h.connect('connection.status', { requestId: revoked.requestId }).reason,
    'host-revoked');
});

test('status reports opened boolean for lost handoff recovery without extra fields', () => {
  const h = harness();
  seedDevice(h, permissions());
  const statusKeys = [
    'approval', 'client', 'consent', 'expiresAt', 'generation', 'id',
    'issuedAt', 'mode', 'opened', 'reason', 'requestId', 'state',
  ].sort();

  const pending = requestConnection(h);
  assert.equal(Object.hasOwn(pending, 'opened'), false);
  const pendingStatus = h.connect('connection.status', { requestId: pending.requestId });
  assert.equal(pendingStatus.state, 'pending');
  assert.equal(pendingStatus.opened, false);
  assert.deepEqual(Object.keys(pendingStatus).sort(), statusKeys);

  const approvedUnopened = requestConnection(h);
  h.consent(consentBody(h, 'allow', approvedUnopened.requestId));
  h.decide(approvedUnopened.requestId, true);
  const unopenedStatus = h.connect('connection.status', {
    requestId: approvedUnopened.requestId,
  });
  assert.equal(unopenedStatus.state, 'approved');
  assert.equal(unopenedStatus.opened, false);
  assert.deepEqual(Object.keys(unopenedStatus).sort(), statusKeys);
  assert.equal(h.connect('connection.cancel', { requestId: approvedUnopened.requestId }).state,
    'cancelled');
  assert.equal(h.connect('connection.status', { requestId: approvedUnopened.requestId }).opened,
    false);

  const consumed = requestConnection(h);
  h.consent(consentBody(h, 'allow', consumed.requestId));
  h.decide(consumed.requestId, true);
  const opened = h.connect('connection.open', { requestId: consumed.requestId });
  assert.equal(opened.origin, APP_URL);
  assert.equal(opened.request.state, 'approved');
  assert.equal(Object.hasOwn(opened.request, 'opened'), false);
  assert.throws(() => h.connect('connection.open', { requestId: consumed.requestId }),
    fails(409, 'already-opened'));

  const consumedStatus = h.connect('connection.status', { requestId: consumed.requestId });
  assert.equal(consumedStatus.state, 'approved');
  assert.equal(consumedStatus.opened, true);
  assert.deepEqual(Object.keys(consumedStatus).sort(), statusKeys);
  assert.equal(Object.hasOwn(consumedStatus, 'openedAt'), false);
  assert.equal(Object.hasOwn(consumedStatus, 'opened_at'), false);

  assert.equal(h.connect('connection.release', { requestId: consumed.requestId }).state,
    'released');
  const releasedStatus = h.connect('connection.status', { requestId: consumed.requestId });
  assert.equal(releasedStatus.state, 'released');
  assert.equal(releasedStatus.opened, true);
  assert.deepEqual(Object.keys(releasedStatus).sort(), statusKeys);
  assert.throws(() => h.connect('connection.open', { requestId: consumed.requestId }),
    fails(409, 'already-opened'));

  const otherAdmin = { ...h.ctx(), actorKey: '3'.repeat(64) };
  assert.throws(() => connections(otherAdmin, 'connection.status', {
    requestId: consumed.requestId,
  }), fails(403, 'forbidden'));
  const otherSession = { ...h.ctx('admin'), sessionRevision: 'session-rev-other' };
  assert.throws(() => connections(otherSession, 'connection.status', {
    requestId: consumed.requestId,
  }), fails(403, 'forbidden'));
});

function attemptPayload(h, attemptId, overrides = {}) {
  return {
    id: h.device.id,
    generation: h.device.generation,
    mode: 'desktop',
    client: 'app',
    attemptId,
    ...overrides,
  };
}

test('connection.request attemptId replays the same request without duplicates or extra audit', () => {
  const h = harness();
  seedDevice(h, permissions());
  const attemptId = randomUUID();
  const payload = attemptPayload(h, attemptId);
  const rowCount = () => h.db.prepare(
    'SELECT COUNT(*) AS count FROM console_connection_request',
  ).get().count;
  const requestedCount = () =>
    h.auditEvents.filter(entry => entry.event === 'connection.requested').length;

  const first = h.connect('connection.request', payload);
  assert.deepEqual(Object.keys(first).sort(), [
    'approval', 'client', 'consent', 'expiresAt', 'generation', 'id',
    'issuedAt', 'mode', 'reason', 'requestId', 'state',
  ]);
  assert.equal(rowCount(), 1);
  assert.equal(requestedCount(), 1);
  const stored = h.db.prepare(
    'SELECT attempt_id FROM console_connection_request WHERE request_id = ?',
  ).get(first.requestId);
  assert.equal(stored.attempt_id, attemptId);
  assert.ok(!JSON.stringify(first).includes(attemptId));
  assert.ok(!h.auditEvents.some(entry => entry.summary.includes(attemptId)));

  const replay = h.connect('connection.request', payload);
  assert.deepEqual(replay, first);
  assert.equal(rowCount(), 1);
  assert.equal(requestedCount(), 1);
  assert.equal(h.pending().length, 1);
  assert.equal(h.consent(pollBody(h)).items.length, 1);

  h.consent(consentBody(h, 'allow', first.requestId));
  const approved = h.decide(first.requestId, true);
  const replayApproved = h.connect('connection.request', payload);
  assert.deepEqual(replayApproved, approved);
  assert.equal(rowCount(), 1);
  assert.equal(requestedCount(), 1);

  const second = h.connect('connection.request', {
    ...payload,
    attemptId: randomUUID(),
  });
  assert.notEqual(second.requestId, first.requestId);
  assert.equal(rowCount(), 2);
  assert.equal(requestedCount(), 2);

  const legacyPayload = {
    id: h.device.id,
    generation: h.device.generation,
    mode: 'desktop',
    client: 'app',
  };
  const legacyA = h.connect('connection.request', legacyPayload);
  const legacyB = h.connect('connection.request', legacyPayload);
  assert.notEqual(legacyA.requestId, legacyB.requestId);
  assert.equal(rowCount(), 4);
  assert.equal(requestedCount(), 4);
  for (const requestId of [legacyA.requestId, legacyB.requestId]) {
    const row = h.db.prepare(
      'SELECT attempt_id FROM console_connection_request WHERE request_id = ?',
    ).get(requestId);
    assert.equal(row.attempt_id, null);
  }
});

test('connection.request attemptId rejects mismatched reuse without side effects', () => {
  const h = harness();
  seedDevice(h, permissions());
  const attemptId = randomUUID();
  const payload = attemptPayload(h, attemptId);
  const first = h.connect('connection.request', payload);
  const snapshot = () => ({
    rows: h.db.prepare(
      'SELECT * FROM console_connection_request ORDER BY request_id',
    ).all().map(row => ({ ...row })),
    audits: h.auditEvents.map(entry => ({ ...entry })),
  });
  const before = snapshot();

  for (const mismatch of [
    { ...payload, mode: 'terminal' },
    { ...payload, client: 'web' },
    { ...payload, generation: 2 },
    { ...payload, id: 'dev-other' },
  ]) {
    assert.throws(() => h.connect('connection.request', mismatch),
      fails(409, 'conflict'));
  }
  assert.deepEqual(snapshot(), before);
  assert.equal(h.connect('connection.status', { requestId: first.requestId }).state, 'pending');
  assert.equal(h.db.prepare(
    'SELECT COUNT(*) AS count FROM console_connection_request',
  ).get().count, 1);
});

test('connection.request attemptId is authenticated and scoped to the requester', () => {
  const h = harness();
  seedDevice(h, permissions());
  assert.equal(h.connect('connection.list', {}).items.length, 1);
  const attemptId = randomUUID();
  const payload = attemptPayload(h, attemptId);
  const rowCount = () => h.db.prepare(
    'SELECT COUNT(*) AS count FROM console_connection_request',
  ).get().count;

  assert.throws(() => h.connect('connection.request', payload, 'viewer'),
    fails(403, 'forbidden'));
  assert.equal(rowCount(), 0);
  const noActor = { ...h.ctx('admin'), actorKey: '' };
  assert.throws(() => connections(noActor, 'connection.request', payload),
    fails(401, 'unauthenticated'));
  assert.equal(rowCount(), 0);

  const first = h.connect('connection.request', payload);
  const other = { ...h.ctx('admin'), actorKey: '4'.repeat(64) };
  const otherView = connections(other, 'connection.request', payload);
  assert.notEqual(otherView.requestId, first.requestId);
  assert.equal(otherView.state, 'pending');
  assert.equal(rowCount(), 2);
  assert.throws(() => connections(other, 'connection.status', {
    requestId: first.requestId,
  }), fails(403, 'forbidden'));
  assert.equal(h.connect('connection.request', payload).requestId, first.requestId);

  h.devices.delete(h.device.id);
  assert.throws(() => h.connect('connection.request', payload), fails(403, 'forbidden'));
  const revoked = h.db.prepare(
    'SELECT state, reason FROM console_connection_request WHERE request_id = ?',
  ).get(first.requestId);
  assert.equal(revoked.state, 'revoked');
  assert.equal(revoked.reason, 'scope-changed');
  assert.equal(rowCount(), 2);

  h.devices.set(h.device.id, h.device);
  const afterRestore = h.connect('connection.request', payload);
  assert.equal(afterRestore.requestId, first.requestId);
  assert.equal(afterRestore.state, 'revoked');
  assert.equal(afterRestore.reason, 'scope-changed');
  assert.equal(rowCount(), 2);
});

test('connection.request attemptId is scoped to the current session revision', () => {
  const h = harness();
  seedDevice(h, permissions());
  const attemptId = randomUUID();
  const payload = attemptPayload(h, attemptId);
  const first = h.connect('connection.request', payload);
  const freshCtx = { ...h.ctx('admin'), sessionRevision: 'session-rev-2' };
  const second = connections(freshCtx, 'connection.request', payload);
  assert.notEqual(second.requestId, first.requestId);
  assert.equal(second.state, 'pending');
  assert.equal(h.db.prepare(
    'SELECT COUNT(*) AS count FROM console_connection_request',
  ).get().count, 2);

  const oldRow = h.db.prepare(
    'SELECT state, attempt_id, session_revision_hash FROM console_connection_request WHERE request_id = ?',
  ).get(first.requestId);
  assert.equal(oldRow.state, 'pending');
  assert.equal(oldRow.attempt_id, attemptId);
  assert.equal(oldRow.session_revision_hash,
    createHash('sha256').update('session-rev-1').digest('hex'));
  const newRow = h.db.prepare(
    'SELECT state, attempt_id, session_revision_hash FROM console_connection_request WHERE request_id = ?',
  ).get(second.requestId);
  assert.equal(newRow.state, 'pending');
  assert.equal(newRow.attempt_id, attemptId);
  assert.equal(newRow.session_revision_hash,
    createHash('sha256').update('session-rev-2').digest('hex'));

  assert.equal(h.connect('connection.request', payload).requestId, first.requestId);
  assert.equal(connections(freshCtx, 'connection.request', payload).requestId,
    second.requestId);
  assert.throws(() => connections(freshCtx, 'connection.request', {
    ...payload,
    mode: 'terminal',
  }), fails(409, 'conflict'));
  assert.equal(h.db.prepare(
    'SELECT COUNT(*) AS count FROM console_connection_request',
  ).get().count, 2);
});

test('connection.request attemptId replays terminal requests without reviving or duplicating', () => {
  {
    const h = harness();
    seedDevice(h, permissions());
    const payload = attemptPayload(h, randomUUID());
    const first = h.connect('connection.request', payload);
    assert.equal(h.connect('connection.cancel', { requestId: first.requestId }).state,
      'cancelled');
    const auditCount = h.auditEvents.length;
    const replay = h.connect('connection.request', payload);
    assert.equal(replay.requestId, first.requestId);
    assert.equal(replay.state, 'cancelled');
    assert.equal(replay.reason, 'operator-cancelled');
    assert.equal(h.auditEvents.length, auditCount);
    assert.equal(h.db.prepare(
      'SELECT COUNT(*) AS count FROM console_connection_request',
    ).get().count, 1);
  }
  {
    const h = harness();
    seedDevice(h, permissions());
    const payload = attemptPayload(h, randomUUID());
    const first = h.connect('connection.request', payload);
    h.now = first.expiresAt;
    const replay = h.connect('connection.request', payload);
    assert.equal(replay.requestId, first.requestId);
    assert.equal(replay.state, 'expired');
    assert.equal(replay.reason, 'expired');
    const expiredCount = () =>
      h.auditEvents.filter(entry => entry.event === 'connection.expired').length;
    assert.equal(expiredCount(), 1);
    const replayAgain = h.connect('connection.request', payload);
    assert.deepEqual(replayAgain, replay);
    assert.equal(expiredCount(), 1);
    assert.equal(h.db.prepare(
      'SELECT COUNT(*) AS count FROM console_connection_request',
    ).get().count, 1);
    assert.equal(h.auditEvents.filter(entry => entry.event === 'connection.requested').length, 1);
  }
  {
    const h = harness();
    seedDevice(h, permissions());
    const payload = attemptPayload(h, randomUUID());
    const first = h.connect('connection.request', payload);
    h.device.suspended = true;
    const replay = h.connect('connection.request', payload);
    assert.equal(replay.requestId, first.requestId);
    assert.equal(replay.state, 'revoked');
    assert.equal(replay.reason, 'suspended');
    const revokedCount = () =>
      h.auditEvents.filter(entry => entry.event === 'connection.revoked').length;
    assert.equal(revokedCount(), 1);
    const replayAgain = h.connect('connection.request', payload);
    assert.deepEqual(replayAgain, replay);
    assert.equal(revokedCount(), 1);
    assert.equal(h.db.prepare(
      'SELECT COUNT(*) AS count FROM console_connection_request',
    ).get().count, 1);
  }
  {
    const h = harness();
    seedDevice(h, permissions());
    const payload = attemptPayload(h, randomUUID());
    const first = h.connect('connection.request', payload);
    h.device.binding = 'binding-b';
    const replay = h.connect('connection.request', payload);
    assert.equal(replay.requestId, first.requestId);
    assert.equal(replay.state, 'revoked');
    assert.equal(replay.reason, 'identity-changed');
    assert.equal(h.db.prepare(
      'SELECT COUNT(*) AS count FROM console_connection_request',
    ).get().count, 1);
    assert.equal(h.auditEvents.filter(entry => entry.event === 'connection.requested').length, 1);
  }
});

test('connection.request validates optional attemptId exactly', () => {
  const h = harness();
  seedDevice(h, permissions());
  const base = {
    id: h.device.id,
    generation: h.device.generation,
    mode: 'desktop',
    client: 'app',
  };
  const invalid = [
    'not-a-uuid',
    '',
    null,
    123,
    true,
    '6BA7B810-9DAD-41D1-80B4-00C04FD430C8',
    '00000000-0000-0000-0000-000000000000',
    '6ba7b810-9dad-11d1-80b4-00c04fd430c8',
    '00000000-0000-4000-c000-000000000000',
    '00000000-0000-4000-8000-00000000000',
    ` ${randomUUID()}`,
    `${randomUUID()}\n`,
    `${randomUUID()}x`,
    undefined,
  ];
  for (const attemptId of invalid) {
    assert.throws(() => h.connect('connection.request', { ...base, attemptId }),
      fails(400, 'invalid-payload'));
  }
  assert.throws(() => h.connect('connection.request', {
    ...base,
    attemptId: randomUUID(),
    extra: true,
  }), fails(400, 'invalid-payload'));
  assert.throws(() => h.connect('connection.request', {
    id: h.device.id,
    generation: h.device.generation,
    mode: 'desktop',
    attemptId: randomUUID(),
  }), fails(400, 'invalid-payload'));
  assert.equal(h.db.prepare(
    'SELECT COUNT(*) AS count FROM console_connection_request',
  ).get().count, 0);
  assert.equal(h.auditEvents.filter(entry => entry.event === 'connection.requested').length, 0);

  const accepted = h.connect('connection.request', {
    ...base,
    attemptId: '00000000-0000-4000-8000-000000000000',
  });
  assert.equal(accepted.state, 'pending');
});

test('legacy connection table migrates attempt_id preserving old rows and unique scope', () => {
  const legacyDb = new DatabaseSync(':memory:');
  legacyDb.exec(`
    CREATE TABLE console_connection_request (
      organization_id TEXT NOT NULL,
      request_id TEXT NOT NULL,
      device_id TEXT NOT NULL,
      binding TEXT NOT NULL,
      generation INTEGER NOT NULL,
      mode TEXT NOT NULL,
      client TEXT NOT NULL,
      operator_key TEXT NOT NULL,
      session_revision_hash TEXT,
      state TEXT NOT NULL,
      consent_state TEXT NOT NULL,
      approval_state TEXT NOT NULL,
      approver_key TEXT,
      issued_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      consent_at INTEGER,
      consent_sequence INTEGER,
      consent_policy_version INTEGER,
      consent_binding TEXT,
      consent_generation INTEGER,
      approval_at INTEGER,
      opened_at INTEGER,
      opened_by_key TEXT,
      ended_at INTEGER,
      reason TEXT,
      PRIMARY KEY (organization_id, request_id)
    );
  `);
  const now = 1_700_000_000_000;
  const insertOld = legacyDb.prepare(`
    INSERT INTO console_connection_request
      (organization_id, request_id, device_id, binding, generation, mode, client,
       operator_key, session_revision_hash, state, consent_state, approval_state,
       issued_at, expires_at, updated_at)
    VALUES ('org-1', ?, 'dev-1', 'binding-a', 1, 'desktop', 'app', ?, ?, 'pending',
      'none', 'pending', ?, ?, ?)
  `);
  insertOld.run('conn_old_1', '9'.repeat(64), null, now, now + 120_000, now);
  insertOld.run('conn_old_2', '8'.repeat(64), 'a'.repeat(64), now, now + 120_000, now);

  const h = harness(legacyDb);
  seedDevice(h, permissions());
  assert.equal(h.connect('connection.list', {}).items.length, 1);

  const columns = legacyDb.prepare(
    "SELECT name FROM pragma_table_info('console_connection_request')",
  ).all().map(row => row.name);
  assert.ok(columns.includes('session_revision_hash'));
  assert.ok(columns.includes('attempt_id'));
  const index = legacyDb.prepare(
    "SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'console_connection_attempt_idx'",
  ).get();
  assert.ok(index !== undefined);
  assert.deepEqual(legacyDb.prepare(`
    SELECT request_id, state, attempt_id, session_revision_hash
    FROM console_connection_request WHERE request_id LIKE 'conn_old_%'
    ORDER BY request_id
  `).all().map(row => ({ ...row })), [
    {
      request_id: 'conn_old_1',
      state: 'pending',
      attempt_id: null,
      session_revision_hash: null,
    },
    {
      request_id: 'conn_old_2',
      state: 'pending',
      attempt_id: null,
      session_revision_hash: 'a'.repeat(64),
    },
  ]);

  const attemptId = randomUUID();
  const payload = attemptPayload(h, attemptId);
  const created = h.connect('connection.request', payload);
  assert.equal(created.state, 'pending');
  assert.equal(h.connect('connection.request', payload).requestId, created.requestId);
  assert.equal(legacyDb.prepare(
    'SELECT COUNT(*) AS count FROM console_connection_request',
  ).get().count, 3);
  const stored = legacyDb.prepare(
    'SELECT attempt_id, session_revision_hash FROM console_connection_request WHERE request_id = ?',
  ).get(created.requestId);
  assert.equal(stored.attempt_id, attemptId);
  assert.equal(stored.session_revision_hash,
    createHash('sha256').update('session-rev-1').digest('hex'));

  assert.throws(() => legacyDb.prepare(`
    INSERT INTO console_connection_request
      (organization_id, request_id, device_id, binding, generation, mode, client,
       attempt_id, operator_key, session_revision_hash, state, consent_state,
       approval_state, issued_at, expires_at, updated_at)
    VALUES ('org-1', 'conn_dup', 'dev-1', 'binding-a', 1, 'desktop', 'app', ?, ?, ?,
      'pending', 'none', 'pending', ?, ?, ?)
  `).run(attemptId, '1'.repeat(64),
    createHash('sha256').update('session-rev-1').digest('hex'),
    now, now + 120_000, now), /UNIQUE/i);

  const legacyCreated = h.connect('connection.request', {
    id: h.device.id,
    generation: h.device.generation,
    mode: 'desktop',
    client: 'app',
  });
  assert.equal(legacyCreated.state, 'pending');
  assert.equal(legacyDb.prepare(
    'SELECT attempt_id FROM console_connection_request WHERE request_id = ?',
  ).get(legacyCreated.requestId).attempt_id, null);
});
