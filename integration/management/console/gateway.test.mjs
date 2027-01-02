import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Readable } from 'node:stream';
import { test } from 'node:test';
import { actorKey, CONSOLE_PATH, openConsoleGateway } from './gateway.mjs';
import { dispatch as defaultDispatch } from './dispatch.mjs';
import { connections, deviceConsent } from './connections.mjs';
import { readPolicyDeliveryState } from './policy-delivery-state.mjs';
import { rejectRequest, RequestError } from '../server/http.mjs';

const ORIGIN = 'https://console.localhost:9443';
const SESSION_REVISION = '0123456789abcdef'.repeat(2);
const STALE_REVISION = 'f'.repeat(32);
const SCOPE_REVISION = 'a'.repeat(64);
const ADMIN_MEMBER = Object.freeze({
  id: 'member-admin', issuer: 'https://issuer.example', subject: 'admin-subject', role: 'admin', sites: ['site-1'],
});
const VIEWER_MEMBER = Object.freeze({
  id: 'member-viewer', issuer: 'https://issuer.example', subject: 'viewer-subject', role: 'viewer', sites: ['site-1'],
});

function makeSession(member, admin) {
  return {
    organization: { id: 'org-1', label: 'Org' },
    principal: { id: member.id, label: member.id, role: member.role },
    permissions: { clients: true, organization: admin },
    scopeRevision: SCOPE_REVISION,
    scope: { sites: [], groups: [], os: [] },
    syncedAt: 0,
  };
}

function createFixture(t, {
  member = ADMIN_MEMBER,
  session = makeSession(ADMIN_MEMBER, true),
  sessionRevision = SESSION_REVISION,
  auth,
  registry,
  dispatch,
  config,
  members,
} = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'rete-console-gateway-'));
  const dbPath = join(directory, 'management.sqlite');
  const effectiveConfig = config ?? {
    db: dbPath, origin: ORIGIN, organization: { id: 'org-1', label: 'Org' },
    ...(members === undefined ? {} : { members }),
  };
  const state = { member, session, sessionRevision };
  const effectiveAuth = auth ?? {
    member: () => state.member,
    sessionRevision: () => state.sessionRevision,
  };
  const effectiveRegistry = registry ?? { me: () => state.session };
  const calls = [];
  const effectiveDispatch = dispatch ?? ((ctx, action, payload) => {
    calls.push({ ctx, action, payload });
    return { action, ok: true };
  });
  const gateway = openConsoleGateway({
    auth: effectiveAuth,
    registry: effectiveRegistry,
    config: effectiveConfig,
    dispatch: effectiveDispatch,
  });
  t.after(() => {
    try {
      gateway.close();
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
  return {
    consoleDb: effectiveConfig.db === ':memory:' ? ':memory:' : `${effectiveConfig.db}.console.sqlite`,
    config: effectiveConfig,
    state,
    auth: effectiveAuth,
    registry: effectiveRegistry,
    calls,
    gateway,
  };
}

function makeRequest({
  method = 'POST',
  url = CONSOLE_PATH,
  headers = {},
  body = { action: 'device.list', payload: {} },
} = {}) {
  const values = {
    origin: ORIGIN,
    'content-type': 'application/json',
    'x-rete-scope-revision': SCOPE_REVISION,
    'x-rete-session-revision': SESSION_REVISION,
  };
  for (const [name, value] of Object.entries(headers)) {
    const key = name.toLowerCase();
    if (value === undefined) delete values[key];
    else values[key] = value;
  }
  const payload = body === undefined ? '' : typeof body === 'string' ? body : JSON.stringify(body);
  const req = Readable.from(payload.length === 0 ? [] : [Buffer.from(payload)]);
  req.method = method;
  req.url = url;
  req.headers = {};
  req.headersDistinct = {};
  for (const [name, value] of Object.entries(values)) {
    const list = Array.isArray(value) ? value : [value];
    req.headers[name] = list.join(', ');
    req.headersDistinct[name] = list;
  }
  req.socket = { encrypted: true };
  return req;
}

function makeResponse() {
  return {
    status: null,
    body: null,
    headers: {},
    headersSent: false,
    destroyed: false,
    writableEnded: false,
    setHeader(name, value) { this.headers[name.toLowerCase()] = value; },
    writeHead(status, responseHeaders = {}) {
      this.status = status;
      this.headersSent = true;
      for (const [name, value] of Object.entries(responseHeaders)) {
        this.headers[name.toLowerCase()] = value;
      }
    },
    end(payload) {
      this.writableEnded = true;
      if (payload !== undefined) this.body = JSON.parse(payload);
    },
  };
}

async function send(gateway, req) {
  const res = makeResponse();
  try {
    await gateway.route(req, res);
  } catch (error) {
    if (!(error instanceof RequestError)) throw error;
    rejectRequest(res, error.status, error.code);
  }
  return { status: res.status, body: res.body, headers: res.headers };
}

function inspectAudit(filename) {
  const db = new DatabaseSync(filename, { readOnly: true });
  try {
    return db.prepare('SELECT id, org, actor, at, event, target, summary FROM console_audit ORDER BY id').all();
  } finally {
    db.close();
  }
}

function inspectProjection(filename) {
  const db = new DatabaseSync(filename, { readOnly: true });
  try {
    return db.prepare(`
      SELECT org, projection_id, audit_id, actor_key, at
      FROM console_access_projection
      ORDER BY id
    `).all();
  } finally {
    db.close();
  }
}

const PROJECTION_AT = 1_725_000_000_000;
let projectionSequence = 0;

function nextProjectionId() {
  projectionSequence += 1;
  return `00000000-0000-4000-8000-${projectionSequence.toString(16).padStart(12, '0')}`;
}

function projectionItem(id, {
  org = 'org-1',
  actor = actorKey(ADMIN_MEMBER),
  at = PROJECTION_AT,
} = {}) {
  return { id, projectionId: nextProjectionId(), org, actorKey: actor, at };
}

function makeProjectionRegistry({
  member = ADMIN_MEMBER,
  session = makeSession(member, member.role === 'admin'),
  pending = [],
  ackFailures = 0,
  accessError = null,
} = {}) {
  const state = {
    pending: pending.map(item => ({ ...item })),
    ackFailures,
    accessError,
    ackCalls: [],
    pendingCalls: [],
    accessCalls: [],
    committed: [],
  };
  let nextId = Math.max(0, ...state.pending.map(item => item.id)) + 1;
  const registry = {
    me: () => session,
    consoleAccess(seenMember, action, payload, now) {
      state.accessCalls.push({ member: seenMember, action, payload, now });
      if (state.accessError !== null) throw state.accessError;
      if (action === 'access.set') {
        state.committed.push({ action, payload, now });
        state.pending.push({
          id: nextId,
          projectionId: nextProjectionId(),
          org: session.organization.id,
          actorKey: actorKey(seenMember),
          at: PROJECTION_AT,
        });
        nextId += 1;
        state.pending.sort((left, right) => left.id - right.id);
        return { action, updated: true, member: seenMember.id };
      }
      return { action, entries: [{ id: 'entry-1' }] };
    },
    pendingAccessAudits(org, limit) {
      state.pendingCalls.push({ org, limit });
      assert.equal(org, 'org-1');
      assert.equal(limit, 33);
      return state.pending.slice(0, limit).map(item => ({ ...item }));
    },
    acknowledgeAccessAudits(org, items) {
      state.ackCalls.push({ org, items: items.map(item => ({ ...item })) });
      assert.equal(org, 'org-1');
      assert.equal(items.length <= 32, true);
      if (state.ackFailures > 0) {
        state.ackFailures -= 1;
        throw new Error('acknowledgement unavailable');
      }
      for (const item of items) {
        const index = state.pending.findIndex(entry =>
          entry.id === item.id && entry.projectionId === item.projectionId &&
          entry.org === item.org && entry.actorKey === item.actorKey && entry.at === item.at);
        if (index === -1) throw new Error('missing pending audit');
        state.pending.splice(index, 1);
      }
      return true;
    },
  };
  return { registry, state };
}

function markTerminal(error, terminalAction) {
  Object.defineProperty(error, 'terminalAction', {
    value: terminalAction,
    enumerable: true,
    writable: false,
    configurable: false,
  });
  return error;
}

test('console gateway runs an authorized action in one transaction and audits from the session', async t => {
  const session = {
    ...makeSession(ADMIN_MEMBER, true),
    organization: { id: 'org-session', label: 'Org' },
    principal: { id: ADMIN_MEMBER.id, label: 'Session actor', role: 'admin' },
  };
  let captured;
  const dispatch = (ctx, action, payload) => {
    captured = { ctx, action, payload };
    assert.equal(ctx.db.prepare('SELECT COUNT(*) AS count FROM console_audit').get().count, 0);
    ctx.audit('device.list', 'fleet', 'Listed fleet');
    return { items: [{ id: 'device-1' }] };
  };
  const fixture = createFixture(t, { session, dispatch });
  assert.equal(existsSync(fixture.consoleDb), false, 'database is lazy');
  const response = await send(fixture.gateway, makeRequest({
    body: { action: 'device.list', payload: { secret: 'payload-secret' } },
  }));
  assert.equal(response.status, 200);
  assert.deepEqual(Object.keys(response.body), ['scopeRevision', 'data']);
  assert.equal(response.body.scopeRevision, SCOPE_REVISION);
  assert.deepEqual(response.body.data, { items: [{ id: 'device-1' }] });
  assert.equal(captured.action, 'device.list');
  assert.deepEqual(captured.payload, { secret: 'payload-secret' });
  assert.equal(captured.ctx.member, ADMIN_MEMBER);
  assert.equal(captured.ctx.session, session);
  assert.equal(captured.ctx.registry, fixture.registry);
  assert.equal(captured.ctx.config, fixture.config);
  assert.equal(captured.ctx.sessionRevision, SESSION_REVISION);
  assert.equal(Number.isSafeInteger(captured.ctx.now), true);
  assert.equal(captured.ctx.admin, true);
  assert.doesNotThrow(() => captured.ctx.requireAdmin());
  assert.equal(captured.ctx.actorKey, actorKey(ADMIN_MEMBER));
  assert.match(captured.ctx.actorKey, /^[0-9a-f]{64}$/);
  assert.equal(existsSync(fixture.consoleDb), true);

  const rows = inspectAudit(fixture.consoleDb);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].org, 'org-session');
  assert.equal(rows[0].actor, actorKey(ADMIN_MEMBER));
  assert.equal(rows[0].at, captured.ctx.now);
  assert.equal(rows[0].event, 'device.list');
  assert.equal(rows[0].target, 'fleet');
  assert.equal(rows[0].summary, 'Listed fleet');
  const serializedAudit = JSON.stringify(rows);
  assert.equal(serializedAudit.includes('payload-secret'), false);
  assert.equal(serializedAudit.includes(ADMIN_MEMBER.id), false);
  assert.equal(serializedAudit.includes(ADMIN_MEMBER.issuer), false);
  assert.equal(serializedAudit.includes(ADMIN_MEMBER.subject), false);
});

test('console gateway denies unauthenticated/stale-scope operations without a database and audits non-admin denials', async t => {
  {
    const fixture = createFixture(t, { member: null });
    const response = await send(fixture.gateway, makeRequest());
    assert.equal(response.status, 401);
    assert.deepEqual(response.body, { code: 'unauthenticated' });
    assert.equal(fixture.calls.length, 0);
    assert.equal(existsSync(fixture.consoleDb), false);
  }
  {
    const fixture = createFixture(t);
    const response = await send(fixture.gateway, makeRequest({
      headers: { 'x-rete-scope-revision': 'b'.repeat(64) },
    }));
    assert.equal(response.status, 403);
    assert.deepEqual(response.body, { code: 'forbidden' });
    assert.equal(fixture.calls.length, 0);
    assert.equal(existsSync(fixture.consoleDb), false);
  }
  {
    let observedAdmin;
    const dispatch = ctx => {
      observedAdmin = ctx.admin;
      ctx.audit('viewer.attempt', 'fleet', 'Denied');
      ctx.requireAdmin();
      return {};
    };
    const fixture = createFixture(t, {
      member: VIEWER_MEMBER,
      session: makeSession(VIEWER_MEMBER, false),
      dispatch,
    });
    const response = await send(fixture.gateway, makeRequest());
    assert.equal(response.status, 403);
    assert.deepEqual(response.body, { code: 'forbidden' });
    assert.equal(observedAdmin, false);
    const rows = inspectAudit(fixture.consoleDb);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].org, 'org-1');
    assert.equal(rows[0].actor, actorKey(VIEWER_MEMBER));
    assert.equal(rows[0].event, 'console.denied');
    assert.equal(rows[0].target, 'device.list');
    assert.equal(rows[0].summary, 'code=forbidden');
  }
});

test('console gateway requires both admin role and organization permission', async t => {
  for (const [name, member, session] of [
    ['viewer role with organization permission', VIEWER_MEMBER, makeSession(VIEWER_MEMBER, true)],
    ['admin role without organization permission', ADMIN_MEMBER, makeSession(ADMIN_MEMBER, false)],
  ]) {
    let observedAdmin = null;
    const dispatch = ctx => {
      observedAdmin = ctx.admin;
      ctx.audit('role.test', 'fleet', 'Denied');
      ctx.requireAdmin();
      return {};
    };
    const fixture = createFixture(t, { member, session, dispatch });
    const response = await send(fixture.gateway, makeRequest());
    assert.equal(response.status, 403, name);
    assert.deepEqual(response.body, { code: 'forbidden' }, name);
    assert.equal(observedAdmin, false, name);
    const rows = inspectAudit(fixture.consoleDb);
    assert.equal(rows.length, 1, name);
    assert.equal(rows[0].org, 'org-1', name);
    assert.equal(rows[0].actor, actorKey(member), name);
    assert.equal(rows[0].event, 'console.denied', name);
    assert.equal(rows[0].target, 'device.list', name);
    assert.equal(rows[0].summary, 'code=forbidden', name);
  }
});

test('console gateway denies a session whose principal does not match the member identity', async t => {
  const session = {
    ...makeSession(ADMIN_MEMBER, true),
    principal: { id: 'different-principal', label: 'Other', role: 'admin' },
  };
  const fixture = createFixture(t, { session });
  const response = await send(fixture.gateway, makeRequest());
  assert.equal(response.status, 403);
  assert.deepEqual(response.body, { code: 'forbidden' });
  assert.equal(fixture.calls.length, 0);
  assert.equal(existsSync(fixture.consoleDb), false);
});

test('console gateway keys audit actors by hashed identity across reassigned member ids', async t => {
  const previous = {
    id: 'member-shared', issuer: 'https://old-issuer.example', subject: 'old-subject', role: 'admin', sites: ['site-1'],
  };
  const reassigned = {
    id: 'member-shared', issuer: 'https://new-issuer.example', subject: 'new-subject', role: 'admin', sites: ['site-1'],
  };
  assert.match(actorKey(previous), /^[0-9a-f]{64}$/);
  assert.equal(actorKey(previous), actorKey({ ...previous }));
  assert.notEqual(actorKey(previous), actorKey(reassigned));

  for (const member of [previous, reassigned]) {
    const fixture = createFixture(t, {
      member,
      session: makeSession(member, true),
      dispatch: ctx => {
        ctx.audit('test.check', 'target', 'checked');
        return {};
      },
    });
    const response = await send(fixture.gateway, makeRequest());
    assert.equal(response.status, 200);
    const rows = inspectAudit(fixture.consoleDb);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].actor, actorKey(member));
    const serialized = JSON.stringify(rows);
    for (const value of [member.id, member.issuer, member.subject]) {
      assert.equal(serialized.includes(value), false);
    }
  }
});

test('console gateway denies historical access when a member id is reassigned during the request', async t => {
  const sharedId = 'member-shared';
  const previous = {
    id: sharedId, issuer: 'https://old-issuer.example', subject: 'old-subject', role: 'admin', sites: ['site-1'],
  };
  const reassigned = {
    id: sharedId, issuer: 'https://new-issuer.example', subject: 'new-subject', role: 'admin', sites: ['site-1'],
  };
  let memberCalls = 0;
  const auth = {
    member: () => (memberCalls++ === 0 ? previous : reassigned),
    sessionRevision: () => SESSION_REVISION,
  };
  const registry = { me: () => makeSession(previous, true) };
  const fixture = createFixture(t, { auth, registry });
  const response = await send(fixture.gateway, makeRequest());
  assert.equal(response.status, 403);
  assert.deepEqual(response.body, { code: 'forbidden' });
  assert.equal(fixture.calls.length, 0);
  assert.equal(existsSync(fixture.consoleDb), false);
});

test('console gateway exposes withDatabase for internal reads without an HTTP route', async t => {
  const fixture = createFixture(t);
  let observed;
  const result = fixture.gateway.withDatabase(db => {
    observed = db.prepare('SELECT COUNT(*) AS count FROM console_audit').get().count;
    return { total: observed + 7 };
  });
  assert.equal(observed, 0);
  assert.deepEqual(result, { total: 7 });
  assert.equal(fixture.calls.length, 0);
  const response = await send(fixture.gateway, makeRequest({ url: `${CONSOLE_PATH}/database` }));
  assert.equal(response.status, 400);
  assert.deepEqual(response.body, { code: 'invalid-console-request' });
});

test('console gateway enforces a single exact Origin header', async t => {
  for (const origin of [undefined, 'https://evil.example', [ORIGIN, ORIGIN]]) {
    const fixture = createFixture(t);
    const response = await send(fixture.gateway, makeRequest({ headers: { origin } }));
    assert.equal(response.status, 403, String(origin));
    assert.deepEqual(response.body, { code: 'forbidden' });
    assert.equal(fixture.calls.length, 0);
    assert.equal(existsSync(fixture.consoleDb), false);
  }
});

test('console gateway enforces method, exact path, credentials, content type, and exact envelope', async t => {
  const cases = [
    ['GET method', { method: 'GET' }, 404, 'not-found'],
    ['query string', { url: `${CONSOLE_PATH}?x=1` }, 400, 'invalid-console-request'],
    ['service bearer', { headers: { authorization: `Bearer ${'a'.repeat(64)}` } }, 401, 'unauthenticated'],
    ['other authorization', { headers: { authorization: 'Basic abc' } }, 401, 'unauthenticated'],
    ['missing content type', { headers: { 'content-type': undefined } }, 415, 'unsupported-media-type'],
    ['duplicate content type', {
      headers: { 'content-type': ['application/json', 'application/json'] },
    }, 415, 'unsupported-media-type'],
    ['extra envelope key', {
      body: { action: 'device.list', payload: {}, extra: true },
    }, 400, 'invalid-console-request'],
    ['bad action', { body: { action: 'device list', payload: {} } }, 400, 'invalid-console-request'],
    ['array payload', { body: { action: 'device.list', payload: [] } }, 400, 'invalid-console-request'],
    ['null payload', { body: { action: 'device.list', payload: null } }, 400, 'invalid-console-request'],
    ['malformed json', { body: '{' }, 400, 'invalid-console-request'],
    ['duplicate envelope key', {
      body: `{"action":"device.list","action":"device.list","payload":{}}`,
    }, 400, 'invalid-console-request'],
    ['duplicate payload key', {
      body: `{"action":"device.list","payload":{"a":1,"a":2}}`,
    }, 400, 'invalid-console-request'],
  ];
  for (const [name, options, status, code] of cases) {
    const fixture = createFixture(t);
    const response = await send(fixture.gateway, makeRequest(options));
    assert.equal(response.status, status, name);
    assert.deepEqual(response.body, { code }, name);
    assert.equal(fixture.calls.length, 0, name);
    assert.equal(existsSync(fixture.consoleDb), false, name);
  }
});

test('console gateway rejects stale or malformed session revisions before and after reading the body', async t => {
  for (const [name, value, status, code] of [
    ['missing', undefined, 400, 'invalid-query'],
    ['duplicate', [SESSION_REVISION, SESSION_REVISION], 400, 'invalid-query'],
    ['malformed', 'A'.repeat(32), 400, 'invalid-query'],
    ['stale', STALE_REVISION, 409, 'stale-session'],
  ]) {
    const fixture = createFixture(t);
    const response = await send(fixture.gateway, makeRequest({
      headers: { 'x-rete-session-revision': value },
    }));
    assert.equal(response.status, status, name);
    assert.deepEqual(response.body, { code }, name);
    assert.equal(fixture.calls.length, 0, name);
    assert.equal(existsSync(fixture.consoleDb), false, name);
  }
  {
    let memberCalls = 0;
    const adminSession = makeSession(ADMIN_MEMBER, true);
    const viewerSession = makeSession(VIEWER_MEMBER, true);
    const auth = {
      member: () => (memberCalls++ === 0 ? ADMIN_MEMBER : VIEWER_MEMBER),
      sessionRevision: () => SESSION_REVISION,
    };
    const registry = { me: member => (member.id === ADMIN_MEMBER.id ? adminSession : viewerSession) };
    const fixture = createFixture(t, { auth, registry });
    const response = await send(fixture.gateway, makeRequest());
    assert.equal(response.status, 403);
    assert.deepEqual(response.body, { code: 'forbidden' });
    assert.equal(fixture.calls.length, 0);
    assert.equal(existsSync(fixture.consoleDb), false);
  }
  {
    let revisionCalls = 0;
    const auth = {
      member: () => ADMIN_MEMBER,
      sessionRevision: () => (revisionCalls++ === 0 ? SESSION_REVISION : STALE_REVISION),
    };
    const registry = { me: () => makeSession(ADMIN_MEMBER, true) };
    const fixture = createFixture(t, { auth, registry });
    const response = await send(fixture.gateway, makeRequest());
    assert.equal(response.status, 409);
    assert.deepEqual(response.body, { code: 'stale-session' });
    assert.equal(fixture.calls.length, 0);
    assert.equal(existsSync(fixture.consoleDb), false);
  }
});

test('console gateway rolls back dispatch writes and audit rows on failure, then reuses the connection', async t => {
  let countInside;
  const dispatch = (ctx, action) => {
    if (action === 'test.rollback') {
      ctx.audit('test.rollback', 'target', 'Rolled back');
      countInside = ctx.db.prepare('SELECT COUNT(*) AS count FROM console_audit').get().count;
      throw new RequestError(409, 'deliberate-conflict');
    }
    ctx.audit('test.commit', 'target', 'Committed');
    return { committed: true };
  };
  const fixture = createFixture(t, { dispatch });
  const first = await send(fixture.gateway, makeRequest({
    body: { action: 'test.rollback', payload: {} },
  }));
  assert.equal(first.status, 409);
  assert.deepEqual(first.body, { code: 'deliberate-conflict' });
  assert.equal(countInside, 1);
  assert.deepEqual(inspectAudit(fixture.consoleDb), []);

  const second = await send(fixture.gateway, makeRequest({
    body: { action: 'test.commit', payload: {} },
  }));
  assert.equal(second.status, 200);
  assert.deepEqual(second.body, { scopeRevision: SCOPE_REVISION, data: { committed: true } });
  const rows = inspectAudit(fixture.consoleDb);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].event, 'test.commit');
});

test('fresh gateway database reports pending device policy delivery before the first pull', t => {
  const fixture = createFixture(t);
  const now = 1_000_000;
  const hex = value => createHash('sha256').update(String(value)).digest('hex');
  const record = {
    id: 'device-1',
    site: 'site-1',
    generation: 1,
    binding: hex('binding:device-1'),
    sequence: 1,
    groupId: 'group-a',
    editVersion: hex('edit:device-1:1'),
  };
  const policies = [
    { id: 'policy-1', module: 'terminal', action: 'deny', mode: 'enforce', version: 1 },
  ];
  const state = fixture.gateway.withDatabase(db => {
    const tables = db.prepare(`
      SELECT name FROM sqlite_master
      WHERE type = 'table' AND name LIKE 'console_device_policy_%'
      ORDER BY name
    `).all().map(row => row.name);
    assert.deepEqual(tables, [
      'console_device_policy_delivery',
      'console_device_policy_event',
      'console_device_policy_receipt',
    ]);
    return readPolicyDeliveryState({
      db,
      organization: 'org-1',
      record,
      policies,
      now,
    });
  });
  assert.equal(state, 'pending');
});

test('console gateway supports an in-memory database', async t => {
  let audited = false;
  const dispatch = ctx => {
    ctx.audit('memory.test', 'target', 'In memory');
    audited = ctx.db.prepare('SELECT COUNT(*) AS count FROM console_audit').get().count === 1;
    return { ok: true };
  };
  const fixture = createFixture(t, {
    config: { db: ':memory:', origin: ORIGIN, organization: { id: 'org-1', label: 'Org' } },
    dispatch,
  });
  const response = await send(fixture.gateway, makeRequest());
  assert.equal(response.status, 200);
  assert.equal(audited, true);
});

test('trusted device audit uses a stable pseudonym and a failing audit denies and rolls back', async t => {
  const fingerprint = 'b'.repeat(64);
  const fixture = createFixture(t);
  fixture.gateway.runTransaction(({ db, now }) => {
    db.exec('CREATE TABLE trusted_probe (value TEXT NOT NULL)');
    db.prepare('INSERT INTO trusted_probe (value) VALUES (?)').run('kept');
    const audit = fixture.gateway.trustedAudit(db, fixture.config, fingerprint, now);
    audit('connection.consent.allowed', 'device-1', 'request conn_1 allowed');
    return {};
  });
  let rows = inspectAudit(fixture.consoleDb);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].org, 'org-1');
  assert.match(rows[0].actor, /^[0-9a-f]{64}$/);
  assert.notEqual(rows[0].actor, fingerprint);
  assert.equal(rows[0].event, 'connection.consent.allowed');
  assert.equal(rows[0].target, 'device-1');
  assert.equal(rows[0].summary, 'request conn_1 allowed');
  assert.equal(JSON.stringify(rows).includes(fingerprint), false);
  const firstActor = rows[0].actor;

  fixture.gateway.runTransaction(({ db, now }) => {
    const audit = fixture.gateway.trustedAudit(db, fixture.config, fingerprint, now);
    audit('connection.consent.denied', 'device-1', 'request conn_1 denied');
    return {};
  });
  rows = inspectAudit(fixture.consoleDb);
  assert.equal(rows.length, 2);
  assert.equal(rows[1].actor, firstActor);

  assert.throws(() => fixture.gateway.runTransaction(({ db, now }) => {
    db.prepare('INSERT INTO trusted_probe (value) VALUES (?)').run('rolled-back');
    const audit = fixture.gateway.trustedAudit(db, fixture.config, fingerprint, now);
    audit('connection.consent.allowed', 'device-1', 'rolled back');
    audit('connection.consent.denied', 'device-1', 'bad\u0000summary');
    return {};
  }), error => error instanceof RequestError && error.status === 400 && error.code === 'invalid-audit');
  assert.equal(inspectAudit(fixture.consoleDb).length, 2);
  const rolledBack = fixture.gateway.withDatabase(db =>
    db.prepare("SELECT COUNT(*) AS count FROM trusted_probe WHERE value = 'rolled-back'").get().count);
  assert.equal(rolledBack, 0);
});

test('console gateway records a denied stale assignment after rollback and rethrows the original error', async t => {
  const original = new RequestError(409, 'stale-assignment');
  const dispatch = ctx => {
    ctx.audit('jobs.start', 'device-1', 'operation=op_secret state=stale-assignment');
    ctx.db.prepare('INSERT INTO denied_probe (value) VALUES (?)').run('rolled-back');
    throw original;
  };
  const fixture = createFixture(t, { dispatch });
  fixture.gateway.withDatabase(db => db.exec('CREATE TABLE denied_probe (value TEXT NOT NULL)'));
  const request = makeRequest({
    body: { action: 'jobs.start', payload: { operationId: 'op_secret', secret: 'payload-secret' } },
  });
  await assert.rejects(fixture.gateway.route(request, makeResponse()), error => error === original);
  const rows = inspectAudit(fixture.consoleDb);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].org, 'org-1');
  assert.equal(rows[0].actor, actorKey(ADMIN_MEMBER));
  assert.equal(rows[0].event, 'console.denied');
  assert.equal(rows[0].target, 'jobs.start');
  assert.equal(rows[0].summary, 'code=stale-assignment');
  const serialized = JSON.stringify(rows);
  assert.equal(serialized.includes('payload-secret'), false);
  assert.equal(serialized.includes('op_secret'), false);
  const remaining = fixture.gateway.withDatabase(db =>
    db.prepare('SELECT COUNT(*) AS count FROM denied_probe').get().count);
  assert.equal(remaining, 0);
});

test('console gateway commits only allowlisted immutable terminal transitions', async t => {
  for (const [action, terminalAction, status, code] of [
    ['connection.open', 'expired', 409, 'expired'],
    ['connection.open', 'revoked', 404, 'revoked'],
    ['connection.status', 'revoked', 409, 'revoked'],
    ['connection.status', 'expired', 403, 'expired'],
    ['connection.release', 'revoked', 403, 'scope-lost'],
    ['connection.cancel', 'expired', 409, 'expired'],
    ['approval.decide', 'revoked', 404, 'revoked'],
    ['approval.revoke', 'expired', 403, 'expired'],
  ]) {
    const dispatch = ctx => {
      ctx.audit(`connection.${terminalAction}`, 'device-1', `request conn_1 ${terminalAction}`);
      ctx.db.prepare('INSERT INTO terminal_probe (value) VALUES (?)').run(`${action}:${terminalAction}`);
      throw markTerminal(new RequestError(status, code), terminalAction);
    };
    const fixture = createFixture(t, { dispatch });
    fixture.gateway.withDatabase(db => db.exec('CREATE TABLE terminal_probe (value TEXT NOT NULL)'));
    const request = makeRequest({ body: { action, payload: {} } });
    await assert.rejects(fixture.gateway.route(request, makeResponse()), error =>
      error instanceof RequestError && error.status === status && error.code === code);
    const rows = inspectAudit(fixture.consoleDb);
    assert.equal(rows.length, 1, `${action} ${terminalAction} ${status}`);
    assert.equal(rows[0].event, `connection.${terminalAction}`, `${action} ${terminalAction}`);
    const stored = fixture.gateway.withDatabase(db =>
      db.prepare('SELECT value FROM terminal_probe').all().map(row => row.value));
    assert.deepEqual(stored, [`${action}:${terminalAction}`], `${action} ${terminalAction} ${status}`);
  }
});

test('console gateway rolls back terminal transitions outside the allowlist or without a valid immutable marker', async t => {
  const cases = [
    ['unlisted action', 'jobs.start', () => markTerminal(new RequestError(409, 'revoked'), 'revoked')],
    ['status 400', 'connection.open', () => markTerminal(new RequestError(400, 'expired'), 'expired')],
    ['status 401', 'connection.status', () => markTerminal(new RequestError(401, 'unauthenticated'), 'revoked')],
    ['invalid terminal value', 'connection.open', () => markTerminal(new RequestError(409, 'expired'), 'cancelled')],
    ['unmarked 409', 'connection.release', () => new RequestError(409, 'revoked')],
    ['mutable marker', 'connection.open', () => {
      const error = new RequestError(409, 'expired');
      error.terminalAction = 'expired';
      return error;
    }],
    ['configurable marker', 'connection.cancel', () => {
      const error = new RequestError(409, 'expired');
      Object.defineProperty(error, 'terminalAction', {
        value: 'expired', enumerable: true, writable: false, configurable: true,
      });
      return error;
    }],
    ['writable marker', 'approval.decide', () => {
      const error = new RequestError(409, 'revoked');
      Object.defineProperty(error, 'terminalAction', {
        value: 'revoked', enumerable: true, writable: true, configurable: false,
      });
      return error;
    }],
    ['accessor marker', 'approval.revoke', () => {
      const error = new RequestError(409, 'expired');
      Object.defineProperty(error, 'terminalAction', {
        get: () => 'expired', enumerable: true, configurable: false,
      });
      return error;
    }],
    ['inherited marker', 'connection.open', () => {
      const proto = Object.create(RequestError.prototype);
      proto.terminalAction = 'expired';
      const error = new RequestError(409, 'expired');
      Object.setPrototypeOf(error, proto);
      return error;
    }],
    ['non-RequestError', 'connection.open', () => {
      const error = new Error('expired');
      error.status = 409;
      error.code = 'expired';
      return markTerminal(error, 'expired');
    }],
  ];
  for (const [name, action, makeError] of cases) {
    const dispatch = ctx => {
      ctx.audit('connection.probe', 'device-1', 'probe');
      ctx.db.prepare('INSERT INTO rollback_probe (value) VALUES (?)').run(name);
      throw makeError();
    };
    const fixture = createFixture(t, { dispatch });
    fixture.gateway.withDatabase(db => db.exec('CREATE TABLE rollback_probe (value TEXT NOT NULL)'));
    const request = makeRequest({ body: { action, payload: {} } });
    await assert.rejects(fixture.gateway.route(request, makeResponse()), error =>
      error instanceof Error && error.status !== undefined && error.code !== undefined);
    const rows = inspectAudit(fixture.consoleDb);
    assert.equal(rows.length, 0, name);
    const remaining = fixture.gateway.withDatabase(db =>
      db.prepare('SELECT COUNT(*) AS count FROM rollback_probe').get().count);
    assert.equal(remaining, 0, name);
  }
});

test('trusted device consent commits a marked terminal transition and audit in a re-opened file database', async t => {
  const fingerprint = 'c'.repeat(64);
  const binding = {
    id: 'device-1', site: 'Site 1', generation: 1, binding: 'binding-1',
    sequence: 5, hasReport: true, suspended: false,
  };
  const registry = {
    me: () => makeSession(ADMIN_MEMBER, true),
    consoleBinding: (id, generation, seenFingerprint) => {
      assert.equal(id, 'device-1');
      assert.equal(generation, 1);
      assert.equal(seenFingerprint, fingerprint);
      return binding;
    },
  };
  const fixture = createFixture(t, { registry });
  const insertConsent = (db, requestId, expiresAt) => db.prepare(`
    INSERT INTO console_connection_request
      (organization_id, request_id, device_id, binding, generation, mode, client,
       operator_key, state, consent_state, approval_state, issued_at, expires_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    'org-1', requestId, 'device-1', 'binding-1', 1, 'desktop', 'app',
    'operator-key', 'pending', 'none', 'pending', 0, expiresAt, 0,
  );
  const environment = ({ db, now }) => ({
    db,
    registry,
    config: fixture.config,
    now,
    audit: fixture.gateway.trustedAudit(db, fixture.config, fingerprint, now),
  });
  const allow = requestId => ({
    action: 'allow', id: 'device-1', generation: 1, sequence: 5, requestId,
  });
  fixture.gateway.runTransaction(({ db, now }) => {
    deviceConsent(environment({ db, now }),
      { action: 'poll', id: 'device-1', generation: 1, sequence: 5 }, fingerprint);
    db.exec('CREATE TABLE trusted_probe (value TEXT NOT NULL)');
    insertConsent(db, 'conn_1', 1000);
    insertConsent(db, 'conn_2', 1000);
    return {};
  });

  let rejected;
  try {
    fixture.gateway.runTransaction(({ db, now }) =>
      deviceConsent(environment({ db, now }), allow('conn_1'), fingerprint),
    { commitTerminal: true });
  } catch (error) {
    rejected = error;
  }
  assert.equal(rejected instanceof RequestError, true);
  assert.equal(rejected.status, 409);
  assert.equal(rejected.code, 'expired');
  assert.deepEqual(Object.getOwnPropertyDescriptor(rejected, 'terminalAction'), {
    value: 'expired', writable: false, enumerable: true, configurable: false,
  });

  assert.throws(() => fixture.gateway.runTransaction(({ db, now }) =>
    deviceConsent(environment({ db, now }), allow('conn_2'), fingerprint)), error =>
    error instanceof RequestError && error.status === 409 && error.code === 'expired' &&
    Object.hasOwn(error, 'terminalAction'));
  assert.throws(() => fixture.gateway.runTransaction(({ db, now }) => {
    db.prepare('INSERT INTO trusted_probe (value) VALUES (?)').run('ordinary-failure');
    const audit = fixture.gateway.trustedAudit(db, fixture.config, fingerprint, now);
    audit('connection.expired', 'device-1', 'ordinary failure');
    throw new Error('ordinary failure');
  }, { commitTerminal: true }), /ordinary failure/);
  assert.throws(() => fixture.gateway.runTransaction(({ db, now }) => {
    db.prepare('INSERT INTO trusted_probe (value) VALUES (?)').run('audit-failure');
    const audit = fixture.gateway.trustedAudit(db, fixture.config, fingerprint, now);
    audit('connection.expired', 'device-1', 'bad\u0000summary');
    return {};
  }, { commitTerminal: true }), error =>
    error instanceof RequestError && error.status === 400 && error.code === 'invalid-audit');

  fixture.gateway.close();
  const reopened = new DatabaseSync(fixture.consoleDb, { readOnly: true });
  let rows;
  let auditRows;
  let probes;
  try {
    rows = reopened.prepare(
      'SELECT request_id, state, reason FROM console_connection_request ORDER BY request_id',
    ).all();
    auditRows = reopened.prepare('SELECT event, target, summary FROM console_audit ORDER BY id').all();
    probes = reopened.prepare('SELECT value FROM trusted_probe').all();
  } finally {
    reopened.close();
  }
  assert.deepEqual(rows.map(row => ({ ...row })), [
    { request_id: 'conn_1', state: 'expired', reason: 'expired' },
    { request_id: 'conn_2', state: 'pending', reason: null },
  ]);
  assert.deepEqual(probes, []);
  assert.equal(auditRows.length, 1);
  assert.equal(auditRows[0].event, 'connection.expired');
  assert.equal(auditRows[0].target, 'device-1');
  assert.equal(auditRows[0].summary, 'request conn_1 expired');
});

test('console gateway commits a release 403 scope loss only when the terminal marker is present', async t => {
  const sessionHash = createHash('sha256').update(SESSION_REVISION, 'utf8').digest('hex');
  const runRelease = async (initialState, registryError) => {
    const registry = {
      me: () => makeSession(ADMIN_MEMBER, true),
      consoleDevice: () => { throw registryError(); },
    };
    const dispatch = (ctx, action, payload) => {
      ctx.db.prepare('INSERT INTO release_probe (value) VALUES (?)').run(action);
      return connections(ctx, action, payload);
    };
    const fixture = createFixture(t, { registry, dispatch });
    fixture.gateway.runTransaction(({ db, now }) => {
      connections({
        db,
        registry: fixture.registry,
        config: fixture.config,
        member: ADMIN_MEMBER,
        session: makeSession(ADMIN_MEMBER, true),
        sessionRevision: SESSION_REVISION,
        actorKey: actorKey(ADMIN_MEMBER),
        now,
        admin: true,
        requireAdmin() {},
        audit() {},
      }, 'connection.list', {});
      db.exec('CREATE TABLE release_probe (value TEXT NOT NULL)');
      db.prepare(`
        INSERT INTO console_connection_request
          (organization_id, request_id, device_id, binding, generation, mode, client,
           operator_key, session_revision_hash, state, consent_state, approval_state,
           approver_key, issued_at, expires_at, updated_at, reason)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        'org-1', 'conn_release', 'device-1', 'binding-1', 1, 'desktop', 'app',
        actorKey(ADMIN_MEMBER), sessionHash, initialState, 'allowed', 'approved',
        'approver-key', 0, 9_999_999_999_999, 0, initialState === 'revoked' ? 'existing' : null,
      );
      return {};
    });
    const response = await send(fixture.gateway, makeRequest({
      body: { action: 'connection.release', payload: { requestId: 'conn_release' } },
    }));
    const row = fixture.gateway.withDatabase(db =>
      db.prepare('SELECT state, reason FROM console_connection_request WHERE request_id = ?')
        .get('conn_release'));
    return {
      response,
      row,
      audits: inspectAudit(fixture.consoleDb),
      probes: fixture.gateway.withDatabase(db =>
        db.prepare('SELECT value FROM release_probe').all().map(entry => entry.value)),
    };
  };

  const committed = await runRelease('approved', () => new RequestError(403, 'forbidden'));
  assert.equal(committed.response.status, 403);
  assert.deepEqual(committed.response.body, { code: 'forbidden' });
  assert.equal(committed.row.state, 'revoked');
  assert.equal(committed.row.reason, 'scope-changed');
  assert.equal(committed.probes.length, 1);
  assert.equal(committed.audits.some(row => row.event === 'connection.revoked'), true);

  const rolledBack = await runRelease('revoked', () => new RequestError(403, 'forbidden'));
  assert.equal(rolledBack.response.status, 403);
  assert.deepEqual(rolledBack.response.body, { code: 'forbidden' });
  assert.equal(rolledBack.row.state, 'revoked');
  assert.equal(rolledBack.row.reason, 'existing');
  assert.deepEqual(rolledBack.probes, []);
  assert.equal(rolledBack.audits.some(row => row.event === 'connection.revoked'), false);
  assert.equal(rolledBack.audits.filter(row => row.event === 'console.denied').length, 1);
});

test('console gateway re-checks authority inside the transaction before approval dispatch', async t => {
  const replacement = {
    ...ADMIN_MEMBER,
    id: 'member-replacement',
    subject: 'replacement-subject',
  };
  let memberCalls = 0;
  const auth = {
    member: () => (++memberCalls <= 2 ? ADMIN_MEMBER : replacement),
    sessionRevision: () => SESSION_REVISION,
  };
  const registry = { me: member => makeSession(member, true) };
  const applied = [];
  const dispatch = (ctx, action) => {
    applied.push(action);
    ctx.audit('approval.decide', 'device-1', 'Approved');
    ctx.db.prepare('INSERT INTO approval_probe (value) VALUES (?)').run(action);
    return { approved: true };
  };
  const fixture = createFixture(t, { auth, registry, dispatch });
  fixture.gateway.withDatabase(db => db.exec('CREATE TABLE approval_probe (value TEXT NOT NULL)'));
  const response = await send(fixture.gateway, makeRequest({
    body: { action: 'approval.decide', payload: { requestId: 'conn_1' } },
  }));
  assert.equal(response.status, 403);
  assert.deepEqual(response.body, { code: 'forbidden' });
  assert.equal(memberCalls, 3);
  assert.deepEqual(applied, []);
  const probes = fixture.gateway.withDatabase(db =>
    db.prepare('SELECT COUNT(*) AS count FROM approval_probe').get().count);
  assert.equal(probes, 0);
  const audits = inspectAudit(fixture.consoleDb);
  assert.equal(audits.some(row => row.event === 'approval.decide'), false);
  assert.equal(audits.some(row =>
    row.event === 'console.denied' && row.target === 'approval.decide'), true);
});

test('console gateway refreshes time and authenticated MFA inside the transaction for approval', async t => {
  let memberCalls = 0;
  let stepUpCalls = 0;
  let mfaExpired = false;
  const auth = {
    member: () => {
      memberCalls += 1;
      if (memberCalls === 3) mfaExpired = true;
      return ADMIN_MEMBER;
    },
    sessionRevision: () => SESSION_REVISION,
    consoleStepUp: () => {
      stepUpCalls += 1;
      if (mfaExpired) return { verified: true, expiresAt: Date.now() - 60_000 };
      return { verified: true, expiresAt: Date.now() + 60_000 };
    },
  };
  const registry = { me: () => makeSession(ADMIN_MEMBER, true) };
  const observed = [];
  const dispatch = (ctx, action) => {
    observed.push({ stepUp: ctx.stepUp, now: ctx.now });
    if (!ctx.stepUp.verified || ctx.stepUp.expiresAt === null || ctx.stepUp.expiresAt <= ctx.now) {
      throw new RequestError(403, 'forbidden');
    }
    ctx.audit('approval.decide', 'device-1', 'Approved');
    ctx.db.prepare('INSERT INTO approval_probe (value) VALUES (?)').run(action);
    return { approved: true };
  };
  const fixture = createFixture(t, { auth, registry, dispatch });
  fixture.gateway.withDatabase(db => db.exec('CREATE TABLE approval_probe (value TEXT NOT NULL)'));
  const response = await send(fixture.gateway, makeRequest({
    body: { action: 'approval.decide', payload: { requestId: 'conn_1' } },
  }));
  assert.equal(response.status, 403);
  assert.deepEqual(response.body, { code: 'forbidden' });
  assert.equal(memberCalls, 3);
  assert.equal(stepUpCalls, 1);
  assert.equal(observed.length, 1);
  assert.equal(observed[0].stepUp.verified, true);
  assert.equal(observed[0].stepUp.expiresAt <= observed[0].now, true);
  const probes = fixture.gateway.withDatabase(db =>
    db.prepare('SELECT COUNT(*) AS count FROM approval_probe').get().count);
  assert.equal(probes, 0);
  const audits = inspectAudit(fixture.consoleDb);
  assert.equal(audits.some(row => row.event === 'approval.decide'), false);
});

const RECONCILE_ACTOR = createHash('sha256')
  .update('console-system:session-reconcile:v1')
  .digest('hex');

function sessionHash(revision) {
  return createHash('sha256').update(revision, 'utf8').digest('hex');
}

function lifetimeAuth({ activeHashes = new Set(), throwingHashes = new Set() } = {}) {
  const callbacks = [];
  const checks = [];
  let bound = null;
  const auth = {
    member: () => ADMIN_MEMBER,
    sessionRevision: () => SESSION_REVISION,
    isConsoleSessionActive(hash) {
      checks.push(hash);
      if (throwingHashes.has(hash)) throw new Error('session store unavailable');
      return activeHashes.has(hash);
    },
    bindConsoleSessionInvalidation(callback) {
      if (typeof callback !== 'function') {
        throw new TypeError('console session invalidation callback must be a function');
      }
      if (bound !== null) throw new Error('console session invalidation already bound');
      bound = callback;
      callbacks.push(callback);
      let released = false;
      return () => {
        if (released) return;
        released = true;
        if (bound === callback) {
          bound = null;
          const index = callbacks.indexOf(callback);
          if (index !== -1) callbacks.splice(index, 1);
        }
      };
    },
  };
  return { auth, callbacks, checks, activeHashes };
}

function createHandoffTable(fixture, db, now) {
  connections({
    db,
    registry: fixture.registry,
    config: fixture.config,
    member: ADMIN_MEMBER,
    session: makeSession(ADMIN_MEMBER, true),
    sessionRevision: SESSION_REVISION,
    actorKey: actorKey(ADMIN_MEMBER),
    now,
    admin: true,
    requireAdmin() {},
    audit() {},
  }, 'connection.list', {});
}

function insertHandoff(db, {
  requestId,
  sessionHash: hash,
  state,
  expiresAt = 9_999_999_999_999,
}) {
  if (state === 'pending') {
    db.prepare(`
      INSERT INTO console_connection_request
        (organization_id, request_id, device_id, binding, generation, mode, client,
         operator_key, session_revision_hash, state, consent_state, approval_state,
         issued_at, expires_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      'org-1', requestId, 'device-1', 'binding-1', 1, 'desktop', 'app',
      'operator-key', hash, 'pending', 'none', 'pending', 0, expiresAt, 0,
    );
    return;
  }
  const opened = state === 'opened';
  db.prepare(`
    INSERT INTO console_connection_request
      (organization_id, request_id, device_id, binding, generation, mode, client,
       operator_key, session_revision_hash, state, consent_state, approval_state,
       approver_key, issued_at, expires_at, updated_at, opened_at, opened_by_key)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    'org-1', requestId, 'device-1', 'binding-1', 1, 'desktop', 'app',
    'operator-key', hash, opened ? 'approved' : state, 'allowed', 'approved',
    'approver-key', 0, expiresAt, 0,
    opened ? 1 : null,
    opened ? actorKey(ADMIN_MEMBER) : null,
  );
}

test('session reconciliation expires and revokes inactive handoffs when reopening a real console database', async t => {
  const activeRevision = '1'.repeat(32);
  const inactiveRevision = '2'.repeat(32);
  const activeHash = sessionHash(activeRevision);
  const inactiveHash = sessionHash(inactiveRevision);
  const lifetime = lifetimeAuth({ activeHashes: new Set([activeHash]) });
  const fixture = createFixture(t, { auth: lifetime.auth });
  fixture.gateway.runTransaction(({ db, now }) => {
    createHandoffTable(fixture, db, now);
    insertHandoff(db, { requestId: 'conn_active_pending', sessionHash: activeHash, state: 'pending' });
    insertHandoff(db, { requestId: 'conn_active_approved', sessionHash: activeHash, state: 'approved' });
    insertHandoff(db, { requestId: 'conn_inactive_pending', sessionHash: inactiveHash, state: 'pending' });
    insertHandoff(db, { requestId: 'conn_inactive_approved', sessionHash: inactiveHash, state: 'approved' });
    insertHandoff(db, { requestId: 'conn_inactive_opened', sessionHash: inactiveHash, state: 'opened' });
    return {};
  });
  fixture.gateway.close();

  const reopened = openConsoleGateway({
    auth: lifetime.auth,
    registry: fixture.registry,
    config: fixture.config,
    dispatch: (ctx, action, payload) => ({ action, payload }),
  });
  let rows;
  try {
    rows = reopened.withDatabase(db => db.prepare(
      'SELECT request_id, state, reason FROM console_connection_request ORDER BY request_id',
    ).all().map(row => ({ ...row })));
  } finally {
    reopened.close();
  }
  assert.deepEqual(rows, [
    { request_id: 'conn_active_approved', state: 'approved', reason: null },
    { request_id: 'conn_active_pending', state: 'pending', reason: null },
    { request_id: 'conn_inactive_approved', state: 'revoked', reason: 'session-invalid' },
    { request_id: 'conn_inactive_opened', state: 'revoked', reason: 'session-invalid' },
    { request_id: 'conn_inactive_pending', state: 'revoked', reason: 'session-invalid' },
  ]);
  const audits = inspectAudit(fixture.consoleDb);
  assert.equal(audits.length, 3);
  assert.equal(audits.every(row => row.actor === RECONCILE_ACTOR), true);
  assert.equal(audits.every(row => row.org === 'org-1'), true);
  assert.equal(audits.every(row => row.event === 'connection.revoked'), true);
  assert.deepEqual(audits.map(row => row.summary).sort(), [
    'request conn_inactive_approved revoked (session-invalid)',
    'request conn_inactive_opened revoked (session-invalid)',
    'request conn_inactive_pending revoked (session-invalid)',
  ]);
  const serialized = JSON.stringify(audits);
  for (const value of [SESSION_REVISION, activeRevision, inactiveRevision, activeHash, inactiveHash]) {
    assert.equal(serialized.includes(value), false);
  }
});

test('session invalidation coalesces into a microtask reconciliation and preserves active handoffs', async t => {
  const activeRevision = '3'.repeat(32);
  const revokedRevision = '4'.repeat(32);
  const activeHash = sessionHash(activeRevision);
  const revokedHash = sessionHash(revokedRevision);
  const lifetime = lifetimeAuth({ activeHashes: new Set([activeHash, revokedHash]) });
  const fixture = createFixture(t, { auth: lifetime.auth });
  fixture.gateway.runTransaction(({ db, now }) => {
    createHandoffTable(fixture, db, now);
    insertHandoff(db, { requestId: 'conn_active', sessionHash: activeHash, state: 'pending' });
    insertHandoff(db, { requestId: 'conn_revoked', sessionHash: revokedHash, state: 'pending' });
    return {};
  });
  lifetime.checks.length = 0;
  lifetime.activeHashes.delete(revokedHash);
  assert.equal(lifetime.callbacks.length, 1);
  const invalidate = lifetime.callbacks[0];
  invalidate();
  invalidate();
  const before = fixture.gateway.withDatabase(db => db.prepare(
    "SELECT state FROM console_connection_request WHERE request_id = 'conn_revoked'",
  ).get().state);
  assert.equal(before, 'pending');
  assert.equal(lifetime.checks.length, 0);
  await new Promise(resolve => setImmediate(resolve));
  const rows = fixture.gateway.withDatabase(db => db.prepare(
    'SELECT request_id, state, reason FROM console_connection_request ORDER BY request_id',
  ).all().map(row => ({ ...row })));
  assert.deepEqual(rows, [
    { request_id: 'conn_active', state: 'pending', reason: null },
    { request_id: 'conn_revoked', state: 'revoked', reason: 'session-invalid' },
  ]);
  assert.deepEqual([...lifetime.checks].sort(), [activeHash, revokedHash].sort());
  const audits = inspectAudit(fixture.consoleDb);
  assert.equal(audits.length, 1);
  assert.equal(audits[0].actor, RECONCILE_ACTOR);
  assert.equal(audits[0].org, 'org-1');
  assert.equal(audits[0].event, 'connection.revoked');
  assert.equal(audits[0].summary, 'request conn_revoked revoked (session-invalid)');
  assert.equal(JSON.stringify(audits).includes(revokedHash), false);

  lifetime.activeHashes.delete(activeHash);
  invalidate();
  fixture.gateway.close();
  assert.equal(lifetime.callbacks.length, 0);
  await new Promise(resolve => setImmediate(resolve));
  assert.doesNotThrow(() => invalidate());
});

test('session reconciliation runs before authority actions and fails closed on verification errors', async t => {
  const activeRevision = '5'.repeat(32);
  const brokenRevision = '6'.repeat(32);
  const activeHash = sessionHash(activeRevision);
  const brokenHash = sessionHash(brokenRevision);
  const lifetime = lifetimeAuth({
    activeHashes: new Set([activeHash]),
    throwingHashes: new Set([brokenHash]),
  });
  const fixture = createFixture(t, { auth: lifetime.auth });
  fixture.gateway.runTransaction(({ db, now }) => {
    createHandoffTable(fixture, db, now);
    insertHandoff(db, { requestId: 'conn_active', sessionHash: activeHash, state: 'pending' });
    insertHandoff(db, { requestId: 'conn_broken', sessionHash: brokenHash, state: 'pending' });
    return {};
  });
  lifetime.checks.length = 0;
  const response = await send(fixture.gateway, makeRequest({
    body: { action: 'approval.list', payload: {} },
  }));
  assert.equal(response.status, 200);
  const rows = fixture.gateway.withDatabase(db => db.prepare(
    'SELECT request_id, state FROM console_connection_request ORDER BY request_id',
  ).all().map(row => ({ ...row })));
  assert.deepEqual(rows, [
    { request_id: 'conn_active', state: 'pending' },
    { request_id: 'conn_broken', state: 'revoked' },
  ]);
  assert.deepEqual([...lifetime.checks].sort(), [activeHash, brokenHash].sort());
});

test('session reconciliation expires truly expired handoffs once with the expiry audit and retains active handoffs', async t => {
  const activeRevision = '7'.repeat(32);
  const expiredRevision = '8'.repeat(32);
  const activeHash = sessionHash(activeRevision);
  const expiredHash = sessionHash(expiredRevision);
  const lifetime = lifetimeAuth({ activeHashes: new Set([activeHash]) });
  const fixture = createFixture(t, { auth: lifetime.auth });
  fixture.gateway.runTransaction(({ db, now }) => {
    createHandoffTable(fixture, db, now);
    insertHandoff(db, { requestId: 'conn_active', sessionHash: activeHash, state: 'pending' });
    insertHandoff(db, {
      requestId: 'conn_expired', sessionHash: expiredHash, state: 'pending', expiresAt: 1,
    });
    return {};
  });
  fixture.gateway.close();

  const reopened = openConsoleGateway({
    auth: lifetime.auth,
    registry: fixture.registry,
    config: fixture.config,
    dispatch: (ctx, action, payload) => ({ action, payload }),
  });
  let rows;
  try {
    rows = reopened.withDatabase(db => db.prepare(
      'SELECT request_id, state, reason FROM console_connection_request ORDER BY request_id',
    ).all().map(row => ({ ...row })));
  } finally {
    reopened.close();
  }
  assert.deepEqual(rows, [
    { request_id: 'conn_active', state: 'pending', reason: null },
    { request_id: 'conn_expired', state: 'expired', reason: 'expired' },
  ]);
  const audits = inspectAudit(fixture.consoleDb);
  assert.equal(audits.length, 1);
  assert.equal(audits[0].org, 'org-1');
  assert.equal(audits[0].actor, RECONCILE_ACTOR);
  assert.equal(audits[0].event, 'connection.expired');
  assert.equal(audits[0].target, 'device-1');
  assert.equal(audits[0].summary, 'request conn_expired expired');

  const reopenedAgain = openConsoleGateway({
    auth: lifetime.auth,
    registry: fixture.registry,
    config: fixture.config,
    dispatch: (ctx, action, payload) => ({ action, payload }),
  });
  try {
    const rowsAgain = reopenedAgain.withDatabase(db => db.prepare(
      'SELECT request_id, state, reason FROM console_connection_request ORDER BY request_id',
    ).all().map(row => ({ ...row })));
    assert.deepEqual(rowsAgain, rows);
  } finally {
    reopenedAgain.close();
  }
  assert.equal(inspectAudit(fixture.consoleDb).length, 1);
});

test('closing and reopening the gateway rebinds invalidation and the old close preserves the new listener', async t => {
  const activeRevision = '9'.repeat(32);
  const revokedRevision = 'a'.repeat(32);
  const activeHash = sessionHash(activeRevision);
  const revokedHash = sessionHash(revokedRevision);
  const lifetime = lifetimeAuth({ activeHashes: new Set([activeHash, revokedHash]) });
  const fixture = createFixture(t, { auth: lifetime.auth });
  fixture.gateway.runTransaction(({ db, now }) => {
    createHandoffTable(fixture, db, now);
    insertHandoff(db, { requestId: 'conn_active', sessionHash: activeHash, state: 'pending' });
    insertHandoff(db, { requestId: 'conn_revoked', sessionHash: revokedHash, state: 'pending' });
    return {};
  });
  assert.equal(lifetime.callbacks.length, 1);
  const firstListener = lifetime.callbacks[0];
  assert.throws(() => openConsoleGateway({
    auth: lifetime.auth,
    registry: fixture.registry,
    config: fixture.config,
    dispatch: (ctx, action, payload) => ({ action, payload }),
  }), /already bound/);
  assert.equal(lifetime.callbacks[0], firstListener);
  fixture.gateway.close();
  assert.equal(lifetime.callbacks.length, 0);

  const reopened = openConsoleGateway({
    auth: lifetime.auth,
    registry: fixture.registry,
    config: fixture.config,
    dispatch: (ctx, action, payload) => ({ action, payload }),
  });
  try {
    assert.equal(lifetime.callbacks.length, 1);
    const secondListener = lifetime.callbacks[0];
    assert.notEqual(secondListener, firstListener);
    fixture.gateway.close();
    assert.equal(lifetime.callbacks.length, 1);
    assert.equal(lifetime.callbacks[0], secondListener);

    lifetime.activeHashes.delete(revokedHash);
    secondListener();
    const before = reopened.withDatabase(db => db.prepare(
      "SELECT state FROM console_connection_request WHERE request_id = 'conn_revoked'",
    ).get().state);
    assert.equal(before, 'pending');
    await new Promise(resolve => setImmediate(resolve));
    const rows = reopened.withDatabase(db => db.prepare(
      'SELECT request_id, state, reason FROM console_connection_request ORDER BY request_id',
    ).all().map(row => ({ ...row })));
    assert.deepEqual(rows, [
      { request_id: 'conn_active', state: 'pending', reason: null },
      { request_id: 'conn_revoked', state: 'revoked', reason: 'session-invalid' },
    ]);
    const audits = inspectAudit(fixture.consoleDb);
    assert.equal(audits.length, 1);
    assert.equal(audits[0].actor, RECONCILE_ACTOR);
    assert.equal(audits[0].event, 'connection.revoked');
    assert.equal(audits[0].summary, 'request conn_revoked revoked (session-invalid)');
  } finally {
    reopened.close();
  }
  assert.equal(lifetime.callbacks.length, 0);
});

test('default dispatch access.set projects audits with the original actor and time', async t => {
  const { registry, state } = makeProjectionRegistry();
  const fixture = createFixture(t, { registry, dispatch: defaultDispatch });
  const response = await send(fixture.gateway, makeRequest({
    body: { action: 'access.set', payload: { memberId: 'member-target', role: 'viewer' } },
  }));
  assert.equal(response.status, 200);
  assert.deepEqual(response.body.data, {
    action: 'access.set', updated: true, member: ADMIN_MEMBER.id,
  });
  assert.equal(Object.hasOwn(response.body.data, 'auditProjectionPending'), false);
  assert.equal(state.accessCalls.length, 1);
  assert.equal(state.accessCalls[0].action, 'access.set');
  assert.equal(state.committed.length, 1);
  assert.equal(state.ackCalls.length, 1);
  assert.equal(state.ackCalls[0].items.length, 1);
  assert.deepEqual(state.pending, []);

  const rows = inspectAudit(fixture.consoleDb);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].org, 'org-1');
  assert.equal(rows[0].actor, actorKey(ADMIN_MEMBER));
  assert.equal(rows[0].at, PROJECTION_AT);
  assert.equal(rows[0].event, 'access.set');
  assert.equal(rows[0].target, 'console-access');
  assert.equal(rows[0].summary, 'access updated');
  const projection = inspectProjection(fixture.consoleDb);
  assert.equal(projection.length, 1);
  assert.equal(projection[0].org, 'org-1');
  assert.equal(projection[0].audit_id, rows[0].id);
  assert.equal(projection[0].actor_key, actorKey(ADMIN_MEMBER));
  assert.equal(projection[0].at, PROJECTION_AT);
  const serialized = JSON.stringify(rows);
  for (const value of [ADMIN_MEMBER.id, ADMIN_MEMBER.issuer, ADMIN_MEMBER.subject]) {
    assert.equal(serialized.includes(value), false);
  }
});

test('access.set keeps the registry commit when projection inserts are ignored and retries on access.list', async t => {
  for (const [name, triggerTable] of [
    ['audit insert ignored', 'console_audit'],
    ['provenance insert ignored', 'console_access_projection'],
  ]) {
    const { registry, state } = makeProjectionRegistry();
    const fixture = createFixture(t, { registry, dispatch: defaultDispatch });
    fixture.gateway.withDatabase(db => db.exec(`
      CREATE TRIGGER ignore_${triggerTable} BEFORE INSERT ON ${triggerTable}
      BEGIN SELECT RAISE(IGNORE); END;
    `));
    const setResult = await send(fixture.gateway, makeRequest({
      body: { action: 'access.set', payload: { memberId: 'member-target' } },
    }));
    assert.equal(setResult.status, 200, name);
    assert.deepEqual(setResult.body.data, {
      action: 'access.set', updated: true, member: ADMIN_MEMBER.id, auditProjectionPending: true,
    }, name);
    assert.equal(state.committed.length, 1, name);
    assert.equal(inspectAudit(fixture.consoleDb).length, 0, name);
    assert.equal(inspectProjection(fixture.consoleDb).length, 0, name);
    assert.equal(state.ackCalls.length, 0, name);
    assert.equal(state.pending.length, 1, name);

    fixture.gateway.withDatabase(db => db.exec(`DROP TRIGGER ignore_${triggerTable}`));
    const listResult = await send(fixture.gateway, makeRequest({
      body: { action: 'access.list', payload: {} },
    }));
    assert.equal(listResult.status, 200, name);
    assert.equal(Object.hasOwn(listResult.body.data, 'auditProjectionPending'), false, name);
    const rows = inspectAudit(fixture.consoleDb);
    assert.equal(rows.length, 1, name);
    assert.equal(rows[0].actor, actorKey(ADMIN_MEMBER), name);
    assert.equal(rows[0].at, PROJECTION_AT, name);
    assert.equal(rows[0].event, 'access.set', name);
    assert.equal(rows[0].target, 'console-access', name);
    assert.equal(rows[0].summary, 'access updated', name);
    const projection = inspectProjection(fixture.consoleDb);
    assert.equal(projection.length, 1, name);
    assert.equal(projection[0].audit_id, rows[0].id, name);
    assert.equal(state.ackCalls.length, 1, name);
    assert.deepEqual(state.pending, [], name);
  }
});

test('access.set reports pending when acknowledgement fails and retries without a duplicate summary', async t => {
  const { registry, state } = makeProjectionRegistry({ ackFailures: 1 });
  const fixture = createFixture(t, { registry, dispatch: defaultDispatch });
  const setResult = await send(fixture.gateway, makeRequest({
    body: { action: 'access.set', payload: { memberId: 'member-target' } },
  }));
  assert.equal(setResult.status, 200);
  assert.deepEqual(setResult.body.data, {
    action: 'access.set', updated: true, member: ADMIN_MEMBER.id, auditProjectionPending: true,
  });
  assert.equal(state.ackCalls.length, 1);
  assert.equal(state.pending.length, 1);
  let rows = inspectAudit(fixture.consoleDb);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].actor, actorKey(ADMIN_MEMBER));
  assert.equal(rows[0].at, PROJECTION_AT);
  let projection = inspectProjection(fixture.consoleDb);
  assert.equal(projection.length, 1);
  assert.equal(projection[0].audit_id, rows[0].id);

  const listResult = await send(fixture.gateway, makeRequest({
    body: { action: 'access.list', payload: {} },
  }));
  assert.equal(listResult.status, 200);
  assert.equal(Object.hasOwn(listResult.body.data, 'auditProjectionPending'), false);
  assert.equal(state.ackCalls.length, 2);
  assert.equal(state.pending.length, 0);
  rows = inspectAudit(fixture.consoleDb);
  assert.equal(rows.length, 1);
  projection = inspectProjection(fixture.consoleDb);
  assert.equal(projection.length, 1);
  assert.equal(projection[0].audit_id, rows[0].id);

  const again = await send(fixture.gateway, makeRequest({
    body: { action: 'access.list', payload: {} },
  }));
  assert.equal(again.status, 200);
  assert.equal(state.ackCalls.length, 2);
  assert.equal(inspectAudit(fixture.consoleDb).length, 1);
});

test('access.set bounds projection to 32 items and flags a larger backlog for the next request', async t => {
  const pending = [];
  for (let index = 1; index <= 33; index += 1) {
    pending.push(projectionItem(index, { at: PROJECTION_AT + index }));
  }
  const { registry, state } = makeProjectionRegistry({ pending });
  const fixture = createFixture(t, { registry, dispatch: defaultDispatch });
  const setResult = await send(fixture.gateway, makeRequest({
    body: { action: 'access.set', payload: { memberId: 'member-target' } },
  }));
  assert.equal(setResult.status, 200);
  assert.equal(setResult.body.data.auditProjectionPending, true);
  assert.equal(state.committed.length, 1);
  assert.equal(state.ackCalls.length, 1);
  assert.equal(state.ackCalls[0].items.length, 32);
  assert.equal(state.pending.length, 2);
  let rows = inspectAudit(fixture.consoleDb);
  assert.equal(rows.length, 32);
  assert.equal(rows[0].at, PROJECTION_AT + 1);
  assert.equal(rows[31].at, PROJECTION_AT + 32);

  const listResult = await send(fixture.gateway, makeRequest({
    body: { action: 'access.list', payload: {} },
  }));
  assert.equal(listResult.status, 200);
  assert.equal(Object.hasOwn(listResult.body.data, 'auditProjectionPending'), false);
  assert.equal(state.ackCalls.length, 2);
  assert.equal(state.ackCalls[1].items.length, 2);
  assert.equal(state.pending.length, 0);
  rows = inspectAudit(fixture.consoleDb);
  assert.equal(rows.length, 34);
  assert.equal(rows[32].at, PROJECTION_AT + 33);
  assert.equal(rows[33].at, PROJECTION_AT);
});

test('audit list and export fail with 503 while pending projection cannot be drained and retry before dispatch', async t => {
  for (const action of ['audit.list', 'audit.export']) {
    const { registry, state } = makeProjectionRegistry({
      pending: [projectionItem(1)],
      ackFailures: 1,
    });
    const calls = [];
    const dispatch = (ctx, seenAction, payload) => {
      calls.push({ ctx, seenAction, payload });
      return { entries: [] };
    };
    const fixture = createFixture(t, { registry, dispatch });
    const failed = await send(fixture.gateway, makeRequest({
      body: { action, payload: {} },
    }));
    assert.equal(failed.status, 503, action);
    assert.deepEqual(failed.body, { code: 'audit-projection-pending' }, action);
    assert.equal(calls.length, 0, action);
    assert.equal(state.ackCalls.length, 1, action);
    assert.equal(state.pending.length, 1, action);
    assert.equal(inspectAudit(fixture.consoleDb).length, 1, action);

    const retried = await send(fixture.gateway, makeRequest({
      body: { action, payload: {} },
    }));
    assert.equal(retried.status, 200, action);
    assert.equal(calls.length, 1, action);
    assert.equal(state.ackCalls.length, 2, action);
    assert.equal(state.pending.length, 0, action);
    assert.equal(inspectAudit(fixture.consoleDb).length, 1, action);
  }
});

test('audit list projects pending access audits before dispatch reads the console database', async t => {
  const { registry, state } = makeProjectionRegistry({ pending: [projectionItem(1)] });
  let observed = null;
  const dispatch = ctx => {
    observed = ctx.db.prepare('SELECT event, target, summary FROM console_audit ORDER BY id').all();
    return { entries: observed.map(row => ({ ...row })) };
  };
  const fixture = createFixture(t, { registry, dispatch });
  const response = await send(fixture.gateway, makeRequest({
    body: { action: 'audit.list', payload: {} },
  }));
  assert.equal(response.status, 200);
  assert.deepEqual(observed.map(row => ({ ...row })), [
    { event: 'access.set', target: 'console-access', summary: 'access updated' },
  ]);
  assert.deepEqual(response.body.data, {
    entries: [{ event: 'access.set', target: 'console-access', summary: 'access updated' }],
  });
  assert.equal(state.pending.length, 0);
  assert.equal(state.ackCalls.length, 1);
});

test('unauthorized access and audit requests fail before projection or registry access', async t => {
  {
    const { registry, state } = makeProjectionRegistry({ member: VIEWER_MEMBER });
    const fixture = createFixture(t, {
      member: VIEWER_MEMBER,
      session: makeSession(VIEWER_MEMBER, false),
      registry,
      dispatch: defaultDispatch,
    });
    const response = await send(fixture.gateway, makeRequest({
      body: { action: 'access.set', payload: { memberId: 'member-target' } },
    }));
    assert.equal(response.status, 403);
    assert.deepEqual(response.body, { code: 'forbidden' });
    assert.equal(state.accessCalls.length, 0);
    assert.equal(state.pendingCalls.length, 0);
    assert.equal(state.ackCalls.length, 0);
    assert.equal(state.pending.length, 0);
    const rows = inspectAudit(fixture.consoleDb);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].event, 'console.denied');
    assert.equal(rows[0].target, 'access.set');
  }
  {
    const { registry, state } = makeProjectionRegistry({
      member: VIEWER_MEMBER,
      pending: [projectionItem(1)],
      ackFailures: 1,
    });
    const dispatch = ctx => {
      ctx.requireAdmin();
      return {};
    };
    const fixture = createFixture(t, {
      member: VIEWER_MEMBER,
      session: makeSession(VIEWER_MEMBER, false),
      registry,
      dispatch,
    });
    const response = await send(fixture.gateway, makeRequest({
      body: { action: 'audit.list', payload: {} },
    }));
    assert.equal(response.status, 403);
    assert.deepEqual(response.body, { code: 'forbidden' });
    assert.equal(state.pendingCalls.length, 0);
    assert.equal(state.ackCalls.length, 0);
  }
});

test('default dispatch access.set surfaces required registry errors without projecting', async t => {
  for (const [name, error, expectedDenied] of [
    ['recognized stale assignment', new RequestError(409, 'stale-assignment'), true],
    ['unrecognized conflict', new RequestError(409, 'access-conflict'), false],
  ]) {
    const { registry, state } = makeProjectionRegistry({ accessError: error });
    const fixture = createFixture(t, { registry, dispatch: defaultDispatch });
    const request = makeRequest({
      body: { action: 'access.set', payload: { memberId: 'member-target' } },
    });
    await assert.rejects(
      fixture.gateway.route(request, makeResponse()),
      thrown => thrown === error,
      name,
    );
    assert.equal(state.accessCalls.length, 1, name);
    assert.equal(state.committed.length, 0, name);
    assert.equal(state.pendingCalls.length, 0, name);
    assert.equal(state.ackCalls.length, 0, name);
    assert.equal(state.pending.length, 0, name);
    assert.deepEqual(inspectProjection(fixture.consoleDb), [], name);
    const rows = inspectAudit(fixture.consoleDb);
    if (expectedDenied) {
      assert.equal(rows.length, 1, name);
      assert.equal(rows[0].org, 'org-1', name);
      assert.equal(rows[0].actor, actorKey(ADMIN_MEMBER), name);
      assert.equal(rows[0].event, 'console.denied', name);
      assert.equal(rows[0].target, 'access.set', name);
      assert.equal(rows[0].summary, 'code=stale-assignment', name);
    } else {
      assert.deepEqual(rows, [], name);
    }
  }
});

test('console gateway badge context uses pure session peek and never mutating authoritative liveness', async t => {
  const activeHash = sessionHash('c'.repeat(32));
  const otherHash = sessionHash('d'.repeat(32));
  const calls = { authoritative: [], peek: [] };
  const auth = {
    member: () => ADMIN_MEMBER,
    sessionRevision: () => SESSION_REVISION,
    isConsoleSessionActive(hash) {
      calls.authoritative.push(hash);
      return true;
    },
    peekConsoleSessionActive(hash) {
      calls.peek.push(hash);
      return hash === activeHash;
    },
    bindConsoleSessionInvalidation() { return () => {}; },
  };
  let observed;
  const dispatch = ctx => {
    observed = {
      active: ctx.isConsoleSessionActive(activeHash),
      other: ctx.isConsoleSessionActive(otherHash),
    };
    return observed;
  };
  const fixture = createFixture(t, { auth, dispatch });
  const response = await send(fixture.gateway, makeRequest({
    body: { action: 'shell.read', payload: {} },
  }));
  assert.equal(response.status, 200);
  assert.deepEqual(response.body.data, { active: true, other: false });
  assert.deepEqual(observed, { active: true, other: false });
  assert.deepEqual(calls.peek, [activeHash, otherHash]);
  assert.deepEqual(calls.authoritative, [], 'badge dispatch must not call authoritative liveness');
});

test('console gateway badge context fails closed when pure session peek is unavailable', async t => {
  const authoritative = [];
  const auth = {
    member: () => ADMIN_MEMBER,
    sessionRevision: () => SESSION_REVISION,
    isConsoleSessionActive(hash) {
      authoritative.push(hash);
      return true;
    },
    bindConsoleSessionInvalidation() { return () => {}; },
  };
  let observed;
  const dispatch = ctx => {
    observed = {
      type: typeof ctx.isConsoleSessionActive,
      active: ctx.isConsoleSessionActive(sessionHash(SESSION_REVISION)),
    };
    return { active: observed.active };
  };
  const fixture = createFixture(t, { auth, dispatch });
  const response = await send(fixture.gateway, makeRequest({
    body: { action: 'shell.read', payload: {} },
  }));
  assert.equal(response.status, 200);
  assert.equal(observed.type, 'function');
  assert.equal(observed.active, false);
  assert.deepEqual(authoritative, [], 'missing peek must not fall back to mutating liveness');
});

test('console gateway reconciliation keeps authoritative liveness while badge reads pure peek', async t => {
  const handoffHash = sessionHash('e'.repeat(32));
  const badgeHash = sessionHash('f'.repeat(32));
  const calls = { authoritative: [], peek: [] };
  const auth = {
    member: () => ADMIN_MEMBER,
    sessionRevision: () => SESSION_REVISION,
    isConsoleSessionActive(hash) {
      calls.authoritative.push(hash);
      return hash !== handoffHash;
    },
    peekConsoleSessionActive(hash) {
      calls.peek.push(hash);
      return hash === badgeHash;
    },
    bindConsoleSessionInvalidation() { return () => {}; },
  };
  let badge;
  const dispatch = ctx => {
    badge = ctx.isConsoleSessionActive(badgeHash);
    return { badge };
  };
  const fixture = createFixture(t, { auth, dispatch });
  fixture.gateway.withDatabase(db => {
    createHandoffTable(fixture, db, 1000);
    insertHandoff(db, { requestId: 'conn_peek', sessionHash: handoffHash, state: 'pending' });
    return {};
  });
  calls.authoritative.length = 0;
  calls.peek.length = 0;
  const response = await send(fixture.gateway, makeRequest({
    body: { action: 'approval.list', payload: {} },
  }));
  assert.equal(response.status, 200);
  assert.deepEqual(response.body.data, { badge: true });
  assert.equal(badge, true);
  assert.deepEqual([...new Set(calls.authoritative)], [handoffHash]);
  assert.deepEqual(calls.peek, [badgeHash]);
  const handoff = fixture.gateway.withDatabase(db => db.prepare(
    'SELECT state, reason FROM console_connection_request WHERE request_id = ?',
  ).get('conn_peek'));
  assert.deepEqual({ ...handoff }, { state: 'revoked', reason: 'session-invalid' });
});

function approvalTestDevice() {
  return {
    id: 'device-1',
    name: 'Laptop One',
    site: 'site-1',
    binding: 'binding-1',
    generation: 1,
    sequence: 1,
    hasReport: true,
    suspended: false,
  };
}

function approvalTestRegistry(device) {
  return {
    me: () => makeSession(ADMIN_MEMBER, true),
    consoleDevice: (member, id) => {
      assert.equal(member.id, ADMIN_MEMBER.id);
      if (id !== device.id) return undefined;
      return { ...device };
    },
    detail: (member, id) => {
      assert.equal(member.id, ADMIN_MEMBER.id);
      assert.equal(id, device.id);
      return {
        device: { name: device.name, group: 'Ops' },
        member: { id: member.id, subject: 'identity-subject' },
      };
    },
  };
}

function approvalTestAuth() {
  return {
    member: () => ADMIN_MEMBER,
    sessionRevision: () => SESSION_REVISION,
    peekConsoleSessionActive: () => true,
  };
}

function createApprovalFixture(t, device) {
  return createFixture(t, {
    auth: approvalTestAuth(),
    registry: approvalTestRegistry(device),
    dispatch: defaultDispatch,
    members: [ADMIN_MEMBER, VIEWER_MEMBER],
  });
}

function insertApprovalPending(db, {
  requestId,
  organizationId = 'org-1',
  deviceId = 'device-1',
  binding = 'binding-1',
  operatorKey = actorKey(VIEWER_MEMBER),
  issuedAt = 1_000,
  expiresAt = 9_999_999_999_999,
}) {
  db.prepare(`
    INSERT INTO console_connection_request
      (organization_id, request_id, device_id, binding, generation, mode, client,
       attempt_id, operator_key, session_revision_hash, state, consent_state,
       approval_state, issued_at, expires_at, updated_at)
    VALUES (?, ?, ?, ?, 1, 'desktop', 'app', ?, ?, ?, 'pending', 'none',
      'pending', ?, ?, ?)
  `).run(
    organizationId, requestId, deviceId, binding, randomUUID(), operatorKey,
    sessionHash(SESSION_REVISION), issuedAt, expiresAt, issuedAt,
  );
}

function snapshotApprovalDatabase(fixture) {
  return fixture.gateway.withDatabase(db => {
    const hasAudit = db.prepare(`
      SELECT COUNT(*) AS count FROM sqlite_master
      WHERE type = 'table' AND name = 'console_audit'
    `).get().count > 0;
    const requests = db.prepare(
      'SELECT * FROM console_connection_request ORDER BY organization_id, request_id',
    ).all().map(row => ({ ...row }));
    const audits = hasAudit
      ? db.prepare('SELECT * FROM console_audit ORDER BY id').all().map(row => ({ ...row }))
      : [];
    return { requests, audits };
  });
}

function assertGenericStale(response, cursorId) {
  assert.equal(response.status, 409);
  assert.deepEqual(Object.keys(response.body), ['code']);
  assert.equal(typeof response.body.code, 'string');
  assert.match(response.body.code, /^[a-z][a-z0-9-]*$/);
  assert.match(response.body.code, /stale/);
  assert.equal(response.body.code.includes(cursorId), false);
  return response.body.code;
}

async function exerciseStaleApprovalCursor(t, kind) {
  const device = approvalTestDevice();
  const fixture = createApprovalFixture(t, device);
  const cursorId = `conn_cursor_${kind}`;
  const laterId = `conn_after_${kind}`;
  fixture.gateway.runTransaction(({ db, now }) => {
    createHandoffTable(fixture, db, now);
    insertApprovalPending(db, { requestId: laterId, issuedAt: 2_000 });
    insertApprovalPending(db, { requestId: cursorId, issuedAt: 1_000 });
    return {};
  });

  const body = { action: 'approval.list', payload: { after: cursorId } };
  const baseline = await send(fixture.gateway, makeRequest({ body }));
  assert.equal(baseline.status, 200, `${kind}: anchored cursor must start valid`);
  assert.equal(
    baseline.body.data.items.some(item => item.requestId === laterId),
    true,
    `${kind}: valid cursor must anchor to later pending work`,
  );

  if (kind === 'suspended') {
    device.suspended = true;
  } else {
    fixture.gateway.withDatabase(db => db.prepare(`
      UPDATE console_connection_request SET expires_at = ?
      WHERE organization_id = 'org-1' AND request_id = ?
    `).run(1, cursorId));
  }

  const expectedState = kind === 'suspended' ? 'revoked' : 'expired';
  const expectedEvent = `connection.${expectedState}`;
  const terminalAudits = snapshot => snapshot.audits.filter(row =>
    (row.event === 'connection.revoked' || row.event === 'connection.expired') &&
    row.target === device.id);

  const first = await send(fixture.gateway, makeRequest({ body }));
  const code = assertGenericStale(first, cursorId);
  const afterFirst = snapshotApprovalDatabase(fixture);
  const cursorRow = afterFirst.requests.find(row =>
    row.organization_id === 'org-1' && row.request_id === cursorId);
  const laterRow = afterFirst.requests.find(row =>
    row.organization_id === 'org-1' && row.request_id === laterId);
  assert.equal(cursorRow.state, expectedState);
  assert.equal(laterRow.state, 'pending');
  const firstTerminalAudits = terminalAudits(afterFirst);
  assert.equal(firstTerminalAudits.length, 1);
  assert.equal(firstTerminalAudits[0].event, expectedEvent);
  assert.equal(firstTerminalAudits[0].org, 'org-1');
  assert.equal(firstTerminalAudits[0].actor, actorKey(ADMIN_MEMBER));
  assert.equal(firstTerminalAudits[0].target, device.id);
  assert.equal(firstTerminalAudits[0].summary.includes(cursorId), true);

  const second = await send(fixture.gateway, makeRequest({ body }));
  assert.equal(assertGenericStale(second, cursorId), code);
  const afterSecond = snapshotApprovalDatabase(fixture);
  assert.deepEqual(afterSecond.requests, afterFirst.requests);
  assert.deepEqual(terminalAudits(afterSecond), firstTerminalAudits);
  return code;
}

test('approval.list rejects a newly stale after cursor with a committed terminal audit once', async t => {
  const suspendedCode = await exerciseStaleApprovalCursor(t, 'suspended');
  const expiredCode = await exerciseStaleApprovalCursor(t, 'expired');
  assert.equal(suspendedCode, expiredCode, 'stale cursor rejection must not reveal the reason');
});

test('approval.list rejects missing, foreign, and malformed cursors without mutating state', async t => {
  const device = approvalTestDevice();
  const fixture = createApprovalFixture(t, device);
  fixture.gateway.runTransaction(({ db, now }) => {
    createHandoffTable(fixture, db, now);
    insertApprovalPending(db, { requestId: 'conn_control_after', issuedAt: 2_000 });
    insertApprovalPending(db, { requestId: 'conn_control_cursor', issuedAt: 1_000 });
    insertApprovalPending(db, {
      requestId: 'conn_foreign_cursor', organizationId: 'org-2', issuedAt: 1_500,
    });
    return {};
  });
  const baseline = await send(fixture.gateway, makeRequest({
    body: { action: 'approval.list', payload: { after: 'conn_control_cursor' } },
  }));
  assert.equal(baseline.status, 200);
  assert.equal(
    baseline.body.data.items.some(item => item.requestId === 'conn_control_after'),
    true,
  );

  for (const [name, after, expectedStatus] of [
    ['missing', 'conn_missing_cursor', null],
    ['foreign', 'conn_foreign_cursor', null],
    ['malformed', 'bad id', 400],
  ]) {
    const before = snapshotApprovalDatabase(fixture);
    const response = await send(fixture.gateway, makeRequest({
      body: { action: 'approval.list', payload: { after } },
    }));
    if (expectedStatus === null) {
      assert.ok(response.status >= 400 && response.status < 500, `${name}: ${response.status}`);
    } else {
      assert.equal(response.status, expectedStatus, name);
      assert.equal(response.body.code, 'invalid-payload', name);
    }
    assert.equal(typeof response.body.code, 'string', name);
    assert.deepEqual(snapshotApprovalDatabase(fixture), before, `${name} mutated state`);
  }
});

const POLICY_ID = 'policy-1';
const POLICY_GROUP_ID = 'group-a';
const policyDispatch = (ctx, action, payload) => {
  ctx.audit(action, POLICY_ID, `policy ${action}`, POLICY_GROUP_ID);
  if (action === 'policy.rollback' && payload.fail === true) {
    throw new RequestError(409, 'simulated-failure');
  }
  return { action, ok: true };
};

const sendPolicy = (gateway, action, payload = {}) =>
  send(gateway, makeRequest({ body: { action, payload } }));

const openFixtureGateway = fixture => openConsoleGateway({
  auth: fixture.auth, registry: fixture.registry, config: fixture.config, dispatch: policyDispatch,
});

function auditGroups(filename, columns = 'id, event, group_id') {
  const db = new DatabaseSync(filename, { readOnly: true });
  try {
    return db.prepare(`SELECT ${columns} FROM console_audit ORDER BY id`).all()
      .map(row => ({ ...row }));
  } finally {
    db.close();
  }
}

test('console gateway persists policy audit group ids across rollback and reopen', async t => {
  const fixture = createFixture(t, { dispatch: policyDispatch });
  assert.equal((await sendPolicy(fixture.gateway, 'policy.publish')).status, 200);
  const failed = await sendPolicy(fixture.gateway, 'policy.rollback', { fail: true });
  assert.equal(failed.status, 409);
  assert.deepEqual(failed.body, { code: 'simulated-failure' });
  assert.deepEqual(auditGroups(fixture.consoleDb), [
    { id: 1, event: 'policy.publish', group_id: POLICY_GROUP_ID },
  ]);
  fixture.gateway.close();
  const reopened = openFixtureGateway(fixture);
  try {
    assert.equal((await sendPolicy(reopened, 'policy.rollback')).status, 200);
  } finally {
    reopened.close();
  }
  assert.deepEqual(auditGroups(fixture.consoleDb), [
    { id: 1, event: 'policy.publish', group_id: POLICY_GROUP_ID },
    { id: 2, event: 'policy.rollback', group_id: POLICY_GROUP_ID },
  ]);
});

test('console gateway migrates legacy audit tables without inventing policy groups', async t => {
  for (const [name, legacyColumn] of [['base legacy', null], ['legacy groupId alias', 'groupId']]) {
    const fixture = createFixture(t, { dispatch: policyDispatch });
    const seed = legacyColumn === null
      ? [['device.list', 'fleet', 'listed fleet']]
      : [
          ['policy.publish', POLICY_ID, 'policy published', POLICY_GROUP_ID],
          ['policy.rollback', POLICY_ID, 'policy rolled back', POLICY_GROUP_ID],
          ['device.list', 'fleet', 'listed fleet', POLICY_GROUP_ID],
        ];
    const legacy = new DatabaseSync(fixture.consoleDb);
    try {
      legacy.exec(`CREATE TABLE console_audit (
        id INTEGER PRIMARY KEY NOT NULL, org TEXT NOT NULL, actor TEXT NOT NULL,
        at INTEGER NOT NULL, event TEXT NOT NULL, target TEXT NOT NULL, summary TEXT NOT NULL
        ${legacyColumn === null ? '' : `, ${legacyColumn} TEXT`}
      )`);
      const insert = legacy.prepare(legacyColumn === null
        ? 'INSERT INTO console_audit (id, org, actor, at, event, target, summary) VALUES (?, ?, ?, ?, ?, ?, ?)'
        : `INSERT INTO console_audit (id, org, actor, at, event, target, summary, ${legacyColumn}) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`);
      seed.forEach(([event, target, summary, groupId], index) => {
        const values = [
          index + 1, 'org-1', actorKey(ADMIN_MEMBER), 1_725_000_000_000 + index, event, target, summary,
        ];
        insert.run(...(legacyColumn === null ? values : [...values, groupId]));
      });
    } finally {
      legacy.close();
    }
    assert.equal((await sendPolicy(fixture.gateway, 'policy.publish')).status, 200, name);
    const failed = await sendPolicy(fixture.gateway, 'policy.rollback', { fail: true });
    assert.equal(failed.status, 409, name);
    const prior = seed.map((entry, index) => ({
      id: index + 1,
      event: entry[0],
      group_id: legacyColumn !== null && entry[3] !== undefined &&
        (entry[0] === 'policy.publish' || entry[0] === 'policy.rollback') ? POLICY_GROUP_ID : null,
    }));
    fixture.gateway.close();
    assert.deepEqual(auditGroups(fixture.consoleDb), [
      ...prior,
      { id: seed.length + 1, event: 'policy.publish', group_id: POLICY_GROUP_ID },
    ], name);
    if (legacyColumn !== null) {
      assert.deepEqual(auditGroups(fixture.consoleDb, 'id, groupId, group_id'), [
        { id: 1, groupId: POLICY_GROUP_ID, group_id: POLICY_GROUP_ID },
        { id: 2, groupId: POLICY_GROUP_ID, group_id: POLICY_GROUP_ID },
        { id: 3, groupId: POLICY_GROUP_ID, group_id: null },
        { id: 4, groupId: null, group_id: POLICY_GROUP_ID },
      ], name);
    }
    const reopened = openFixtureGateway(fixture);
    try {
      assert.equal((await sendPolicy(reopened, 'policy.rollback')).status, 200, name);
    } finally {
      reopened.close();
    }
    assert.deepEqual(auditGroups(fixture.consoleDb).slice(-1), [
      { id: seed.length + 2, event: 'policy.rollback', group_id: POLICY_GROUP_ID },
    ], name);
  }
});

function approvalLifetimeAuth(lifetime) {
  return {
    ...lifetime.auth,
    peekConsoleSessionActive: hash => lifetime.activeHashes.has(hash),
  };
}

function createLifetimeApprovalFixture(t, device, lifetime) {
  return createFixture(t, {
    auth: approvalLifetimeAuth(lifetime),
    registry: approvalTestRegistry(device),
    dispatch: defaultDispatch,
    members: [ADMIN_MEMBER, VIEWER_MEMBER],
  });
}

function insertLifetimeApprovalPending(db, {
  requestId,
  sessionRevisionHash = sessionHash(SESSION_REVISION),
  organizationId = 'org-1',
  deviceId = 'device-1',
  binding = 'binding-1',
  operatorKey = actorKey(VIEWER_MEMBER),
  issuedAt = 1_000,
  expiresAt = 9_999_999_999_999,
}) {
  db.prepare(`
    INSERT INTO console_connection_request
      (organization_id, request_id, device_id, binding, generation, mode, client,
       attempt_id, operator_key, session_revision_hash, state, consent_state,
       approval_state, issued_at, expires_at, updated_at)
    VALUES (?, ?, ?, ?, 1, 'desktop', 'app', ?, ?, ?, 'pending', 'none',
      'pending', ?, ?, ?)
  `).run(
    organizationId, requestId, deviceId, binding, randomUUID(), operatorKey,
    sessionRevisionHash, issuedAt, expiresAt, issuedAt,
  );
}

function cursorTerminalAudits(snapshot, deviceId, requestId) {
  return snapshot.audits.filter(row =>
    (row.event === 'connection.revoked' || row.event === 'connection.expired') &&
    row.target === deviceId && row.summary.includes(requestId));
}

test('approval.list with session lifetime rejects invalid after cursors without reconciling unrelated handoffs', async t => {
  const currentHash = sessionHash(SESSION_REVISION);
  const inactiveHash = sessionHash('d'.repeat(32));
  for (const [name, after, expectedStatus] of [
    ['malformed', 'bad id', 400],
    ['unknown', 'conn_missing_cursor', null],
    ['foreign', 'conn_foreign_cursor', null],
  ]) {
    const device = approvalTestDevice();
    const lifetime = lifetimeAuth({ activeHashes: new Set([currentHash]) });
    const fixture = createLifetimeApprovalFixture(t, device, lifetime);
    assert.equal(lifetime.callbacks.length, 1, `${name}: lifetime invalidation must be bound`);
    fixture.gateway.runTransaction(({ db, now }) => {
      createHandoffTable(fixture, db, now);
      insertLifetimeApprovalPending(db, { requestId: 'conn_control_after', issuedAt: 2_000 });
      insertLifetimeApprovalPending(db, { requestId: 'conn_control_cursor', issuedAt: 1_000 });
      insertLifetimeApprovalPending(db, {
        requestId: 'conn_foreign_cursor', organizationId: 'org-2', issuedAt: 1_500,
      });
      return {};
    });
    const baseline = await send(fixture.gateway, makeRequest({
      body: { action: 'approval.list', payload: { after: 'conn_control_cursor' } },
    }));
    assert.equal(baseline.status, 200, `${name}: anchored cursor must start valid`);
    assert.equal(
      baseline.body.data.items.some(item => item.requestId === 'conn_control_after'),
      true,
      `${name}: baseline must anchor to later pending work`,
    );

    fixture.gateway.runTransaction(({ db }) => {
      insertLifetimeApprovalPending(db, {
        requestId: 'conn_unrelated_overdue', issuedAt: 500, expiresAt: 1,
      });
      insertLifetimeApprovalPending(db, {
        requestId: 'conn_unrelated_inactive',
        sessionRevisionHash: inactiveHash,
        issuedAt: 600,
      });
      return {};
    });
    const before = snapshotApprovalDatabase(fixture);
    const beforeOverdue = before.requests.find(row =>
      row.organization_id === 'org-1' && row.request_id === 'conn_unrelated_overdue');
    const beforeInactive = before.requests.find(row =>
      row.organization_id === 'org-1' && row.request_id === 'conn_unrelated_inactive');
    assert.equal(beforeOverdue.state, 'pending', name);
    assert.equal(beforeInactive.state, 'pending', name);

    const response = await send(fixture.gateway, makeRequest({
      body: { action: 'approval.list', payload: { after } },
    }));
    if (expectedStatus === null) {
      assert.ok(response.status >= 400 && response.status < 500, `${name}: ${response.status}`);
    } else {
      assert.equal(response.status, expectedStatus, name);
      assert.equal(response.body.code, 'invalid-payload', name);
    }
    assert.equal(typeof response.body.code, 'string', name);
    assert.equal(JSON.stringify(response.body).includes(after), false, `${name}: cursor echoed`);

    const afterSnapshot = snapshotApprovalDatabase(fixture);
    assert.deepEqual(afterSnapshot, before, `${name} reconciled unrelated handoffs`);
    assert.deepEqual(cursorTerminalAudits(afterSnapshot, device.id, 'conn_unrelated_overdue'), [], name);
    assert.deepEqual(cursorTerminalAudits(afterSnapshot, device.id, 'conn_unrelated_inactive'), [], name);
    const serializedAudits = JSON.stringify(afterSnapshot.audits);
    for (const value of [currentHash, inactiveHash, SESSION_REVISION]) {
      assert.equal(serializedAudits.includes(value), false, name);
    }
  }
});

async function exerciseLifetimeStaleApprovalCursor(t, kind) {
  const device = approvalTestDevice();
  const currentHash = sessionHash(SESSION_REVISION);
  const lifetime = lifetimeAuth({ activeHashes: new Set([currentHash]) });
  const fixture = createLifetimeApprovalFixture(t, device, lifetime);
  assert.equal(lifetime.callbacks.length, 1, `${kind}: lifetime invalidation must be bound`);
  const cursorId = `conn_lifetime_cursor_${kind}`;
  const laterId = `conn_lifetime_after_${kind}`;
  fixture.gateway.runTransaction(({ db, now }) => {
    createHandoffTable(fixture, db, now);
    insertLifetimeApprovalPending(db, { requestId: laterId, issuedAt: 2_000 });
    insertLifetimeApprovalPending(db, { requestId: cursorId, issuedAt: 1_000 });
    return {};
  });

  const body = { action: 'approval.list', payload: { after: cursorId } };
  const baseline = await send(fixture.gateway, makeRequest({ body }));
  assert.equal(baseline.status, 200, `${kind}: anchored cursor must start valid`);
  assert.equal(
    baseline.body.data.items.some(item => item.requestId === laterId),
    true,
    `${kind}: valid cursor must anchor to later pending work`,
  );

  if (kind === 'suspended') {
    device.suspended = true;
  } else {
    fixture.gateway.withDatabase(db => db.prepare(`
      UPDATE console_connection_request SET expires_at = ?
      WHERE organization_id = 'org-1' AND request_id = ?
    `).run(1, cursorId));
  }

  const expectedState = kind === 'suspended' ? 'revoked' : 'expired';
  const expectedEvent = `connection.${expectedState}`;
  const first = await send(fixture.gateway, makeRequest({ body }));
  const code = assertGenericStale(first, cursorId);
  const afterFirst = snapshotApprovalDatabase(fixture);
  const cursorRow = afterFirst.requests.find(row =>
    row.organization_id === 'org-1' && row.request_id === cursorId);
  const laterRow = afterFirst.requests.find(row =>
    row.organization_id === 'org-1' && row.request_id === laterId);
  assert.equal(cursorRow.state, expectedState, kind);
  assert.equal(laterRow.state, 'pending', kind);
  const terminal = cursorTerminalAudits(afterFirst, device.id, cursorId);
  assert.equal(terminal.length, 1, kind);
  assert.equal(terminal[0].event, expectedEvent, kind);
  assert.equal(terminal[0].org, 'org-1', kind);
  assert.equal(terminal[0].actor, actorKey(ADMIN_MEMBER), kind);
  assert.notEqual(terminal[0].actor, RECONCILE_ACTOR, kind);
  assert.notEqual(terminal[0].actor, actorKey(VIEWER_MEMBER), kind);
  assert.equal(terminal[0].target, device.id, kind);
  assert.equal(terminal[0].summary.includes(cursorId), true, kind);
  const serializedAudits = JSON.stringify(afterFirst.audits);
  for (const value of [currentHash, SESSION_REVISION]) {
    assert.equal(serializedAudits.includes(value), false, kind);
  }

  const second = await send(fixture.gateway, makeRequest({ body }));
  assert.equal(assertGenericStale(second, cursorId), code, kind);
  const afterSecond = snapshotApprovalDatabase(fixture);
  assert.deepEqual(afterSecond.requests, afterFirst.requests, kind);
  assert.deepEqual(cursorTerminalAudits(afterSecond, device.id, cursorId), terminal, kind);
  return code;
}

test('approval.list with session lifetime rejects newly stale cursors with one current-actor terminal audit', async t => {
  const suspendedCode = await exerciseLifetimeStaleApprovalCursor(t, 'suspended');
  const expiredCode = await exerciseLifetimeStaleApprovalCursor(t, 'expired');
  assert.equal(suspendedCode, expiredCode, 'stale cursor rejection must not reveal the reason');
});

async function exerciseStaleSessionApprovalCursor(t, mode) {
  const device = approvalTestDevice();
  const currentHash = sessionHash(SESSION_REVISION);
  const cursorRevision = 'd'.repeat(32);
  const laterRevision = 'e'.repeat(32);
  const cursorHash = sessionHash(cursorRevision);
  const laterHash = sessionHash(laterRevision);
  const lifetime = lifetimeAuth({
    activeHashes: new Set([currentHash, cursorHash, laterHash]),
  });
  const fixture = createLifetimeApprovalFixture(t, device, lifetime);
  assert.equal(lifetime.callbacks.length, 1, `${mode}: lifetime invalidation must be bound`);
  const cursorId = 'conn_lifetime_session_cursor';
  const laterId = 'conn_lifetime_session_after';
  fixture.gateway.runTransaction(({ db, now }) => {
    createHandoffTable(fixture, db, now);
    insertLifetimeApprovalPending(db, {
      requestId: laterId, sessionRevisionHash: laterHash, issuedAt: 2_000,
    });
    insertLifetimeApprovalPending(db, {
      requestId: cursorId, sessionRevisionHash: cursorHash, issuedAt: 1_000,
    });
    return {};
  });
  const body = { action: 'approval.list', payload: { after: cursorId } };
  const baseline = await send(fixture.gateway, makeRequest({ body }));
  assert.equal(baseline.status, 200, `${mode}: anchored cursor must start valid`);
  assert.equal(
    baseline.body.data.items.some(item => item.requestId === laterId),
    true,
    `${mode}: baseline must anchor to later pending work`,
  );

  lifetime.activeHashes.delete(cursorHash);
  if (mode === 'invalidation') {
    lifetime.callbacks[0]();
    await new Promise(resolve => setImmediate(resolve));
    const mid = snapshotApprovalDatabase(fixture);
    const midCursor = mid.requests.find(row =>
      row.organization_id === 'org-1' && row.request_id === cursorId);
    assert.equal(midCursor.state, 'revoked', mode);
    assert.equal(midCursor.reason, 'session-invalid', mode);
  }

  const first = await send(fixture.gateway, makeRequest({ body }));
  const code = assertGenericStale(first, cursorId);
  const afterFirst = snapshotApprovalDatabase(fixture);
  const cursorRow = afterFirst.requests.find(row =>
    row.organization_id === 'org-1' && row.request_id === cursorId);
  const laterRow = afterFirst.requests.find(row =>
    row.organization_id === 'org-1' && row.request_id === laterId);
  assert.equal(cursorRow.state, 'revoked', mode);
  assert.equal(cursorRow.reason, 'session-invalid', mode);
  assert.equal(laterRow.state, 'pending', mode);
  const terminal = cursorTerminalAudits(afterFirst, device.id, cursorId);
  assert.equal(terminal.length, 1, mode);
  assert.equal(terminal[0].event, 'connection.revoked', mode);
  assert.equal(terminal[0].org, 'org-1', mode);
  assert.equal(terminal[0].target, device.id, mode);
  assert.equal(terminal[0].summary.includes(cursorId), true, mode);
  assert.equal(
    [actorKey(ADMIN_MEMBER), RECONCILE_ACTOR].includes(terminal[0].actor),
    true,
    mode,
  );
  assert.notEqual(terminal[0].actor, actorKey(VIEWER_MEMBER), mode);
  const serializedAudits = JSON.stringify(afterFirst.audits);
  for (const value of [
    currentHash, cursorHash, laterHash, SESSION_REVISION, cursorRevision, laterRevision,
  ]) {
    assert.equal(serializedAudits.includes(value), false, mode);
  }

  const second = await send(fixture.gateway, makeRequest({ body }));
  assert.equal(assertGenericStale(second, cursorId), code, mode);
  const afterSecond = snapshotApprovalDatabase(fixture);
  assert.deepEqual(afterSecond.requests, afterFirst.requests, mode);
  assert.deepEqual(cursorTerminalAudits(afterSecond, device.id, cursorId), terminal, mode);
  return code;
}

test('approval.list with session lifetime fails closed for a stale-session anchored cursor', async t => {
  const livenessCode = await exerciseStaleSessionApprovalCursor(t, 'liveness');
  const invalidationCode = await exerciseStaleSessionApprovalCursor(t, 'invalidation');
  assert.equal(livenessCode, invalidationCode, 'stale session rejection must not reveal the reason');
});

function createPeekUnavailableApprovalFixture(t, device, lifetime, mode) {
  const auth = { ...lifetime.auth };
  if (mode === 'missing') {
    delete auth.peekConsoleSessionActive;
  } else if (mode === 'throwing') {
    auth.peekConsoleSessionActive = () => {
      throw new Error('session peek unavailable');
    };
  } else {
    throw new Error(`unknown peek mode: ${mode}`);
  }
  return createFixture(t, {
    auth,
    registry: approvalTestRegistry(device),
    dispatch: defaultDispatch,
    members: [ADMIN_MEMBER, VIEWER_MEMBER],
  });
}

function seedLiveApprovalRows(fixture, anchorId, laterId) {
  fixture.gateway.runTransaction(({ db, now }) => {
    createHandoffTable(fixture, db, now);
    insertLifetimeApprovalPending(db, { requestId: laterId, issuedAt: 2_000 });
    insertLifetimeApprovalPending(db, { requestId: anchorId, issuedAt: 1_000 });
    return {};
  });
}

test('approval.list fails safe without mutating live handoffs when pure session peek is missing or throws', async t => {
  for (const mode of ['missing', 'throwing']) {
    const device = approvalTestDevice();
    const currentHash = sessionHash(SESSION_REVISION);
    const lifetime = lifetimeAuth({ activeHashes: new Set([currentHash]) });
    const fixture = createPeekUnavailableApprovalFixture(t, device, lifetime, mode);
    assert.equal(lifetime.callbacks.length, 1, `${mode}: invalidation listener bound`);
    const anchorId = `conn_peek_${mode}_anchor`;
    const laterId = `conn_peek_${mode}_later`;
    seedLiveApprovalRows(fixture, anchorId, laterId);

    for (const [label, payload] of [
      ['anchored', { after: anchorId }],
      ['live rows', {}],
    ]) {
      const before = snapshotApprovalDatabase(fixture);
      assert.equal(before.requests.length > 0, true, `${mode}/${label}: target rows exist`);
      assert.equal(
        before.requests.every(row => row.state === 'pending'),
        true,
        `${mode}/${label}: target rows start live`,
      );
      const response = await send(fixture.gateway, makeRequest({
        body: { action: 'approval.list', payload },
      }));
      assert.equal(
        response.status >= 500 && response.status < 600,
        true,
        `${mode}/${label}: unavailable liveness must fail safe, got ${response.status}`,
      );
      assert.equal(typeof response.body.code, 'string', `${mode}/${label}: error code`);
      assert.equal(Object.hasOwn(response.body, 'data'), false, `${mode}/${label}: no data committed`);
      assert.equal(
        JSON.stringify(response.body).includes(anchorId),
        false,
        `${mode}/${label}: cursor must not be echoed`,
      );

      const after = snapshotApprovalDatabase(fixture);
      assert.deepEqual(after, before, `${mode}/${label}: fail-safe response mutated state`);
      assert.equal(
        after.requests.every(row => row.state === 'pending'),
        true,
        `${mode}/${label}: live rows stay pending`,
      );
      assert.equal(
        cursorTerminalAudits(after, device.id, anchorId).length,
        0,
        `${mode}/${label}: anchor must not be fabricated as rejected`,
      );
      assert.equal(
        cursorTerminalAudits(after, device.id, laterId).length,
        0,
        `${mode}/${label}: live later row must not be fabricated as rejected`,
      );
      const serializedAudits = JSON.stringify(after.audits);
      for (const value of [currentHash, SESSION_REVISION]) {
        assert.equal(
          serializedAudits.includes(value),
          false,
          `${mode}/${label}: session hash must not be audited`,
        );
      }
    }
  }
});

test('approval.list distinguishes genuine false pure peek from unavailable liveness', async t => {
  const device = approvalTestDevice();
  const currentHash = sessionHash(SESSION_REVISION);
  const cursorHash = sessionHash('d'.repeat(32));
  const lifetime = lifetimeAuth({ activeHashes: new Set([currentHash, cursorHash]) });
  const fixture = createLifetimeApprovalFixture(t, device, lifetime);
  assert.equal(lifetime.callbacks.length, 1, 'invalidation listener bound');
  const anchorId = 'conn_genuine_false_anchor';
  const laterId = 'conn_genuine_false_later';
  fixture.gateway.runTransaction(({ db, now }) => {
    createHandoffTable(fixture, db, now);
    insertLifetimeApprovalPending(db, {
      requestId: laterId, sessionRevisionHash: currentHash, issuedAt: 2_000,
    });
    insertLifetimeApprovalPending(db, {
      requestId: anchorId, sessionRevisionHash: cursorHash, issuedAt: 1_000,
    });
    return {};
  });

  const body = { action: 'approval.list', payload: { after: anchorId } };
  const baseline = await send(fixture.gateway, makeRequest({ body }));
  assert.equal(baseline.status, 200, 'anchored cursor starts valid');
  assert.equal(
    baseline.body.data.items.length > 0,
    true,
    'baseline anchors to later live work',
  );

  lifetime.activeHashes.delete(cursorHash);
  const response = await send(fixture.gateway, makeRequest({ body }));
  assert.equal(response.status === 503, false, 'genuine false is not unavailable');
  assert.equal(response.status, 409, 'genuine false cursor is stale');
  assert.equal(typeof response.body.code, 'string', 'stale rejection has a code');
  assert.equal(JSON.stringify(response.body).includes(anchorId), false, 'cursor not echoed');

  const after = snapshotApprovalDatabase(fixture);
  const anchorRow = after.requests.find(row =>
    row.organization_id === 'org-1' && row.request_id === anchorId);
  const laterRow = after.requests.find(row =>
    row.organization_id === 'org-1' && row.request_id === laterId);
  assert.equal(anchorRow.state, 'revoked', 'stale cursor is revoked');
  assert.equal(anchorRow.reason, 'session-invalid', 'stale cursor keeps its reason');
  assert.equal(laterRow.state, 'pending', 'later live row remains pending');
  assert.equal(
    cursorTerminalAudits(after, device.id, anchorId).length,
    1,
    'genuine false cursor records one terminal audit',
  );
  assert.equal(
    after.audits.filter(row => row.event === 'console.denied').length,
    0,
    'genuine false is not audited as an infrastructure rejection',
  );
});

test('console gateway badge context does not fall back to authoritative liveness when pure peek throws', async t => {
  const authoritative = [];
  const auth = {
    member: () => ADMIN_MEMBER,
    sessionRevision: () => SESSION_REVISION,
    isConsoleSessionActive(hash) {
      authoritative.push(hash);
      return true;
    },
    peekConsoleSessionActive() {
      throw new Error('session peek unavailable');
    },
    bindConsoleSessionInvalidation() { return () => {}; },
  };
  let observed;
  const dispatch = ctx => {
    observed = ctx.isConsoleSessionActive(sessionHash(SESSION_REVISION));
    return { observed };
  };
  const fixture = createFixture(t, { auth, dispatch });
  const response = await send(fixture.gateway, makeRequest({
    body: { action: 'shell.read', payload: {} },
  }));
  assert.equal(response.status, 200, 'badge availability remains a read-only view');
  assert.equal(observed, false, 'throwing peek fails closed for the badge');
  assert.equal(response.body.data.observed, false, 'badge data reports unavailable as inactive');
  assert.deepEqual(
    authoritative,
    [],
    'throwing peek must not fall back to authoritative liveness',
  );
});

function createMutableLifetimeApprovalFixture(t, device, lifetime) {
  const mode = { authoritative: 'live', peek: 'live' };
  const base = approvalLifetimeAuth(lifetime);
  const auth = {
    ...base,
    isConsoleSessionActive(hash) {
      if (mode.authoritative === 'throw') throw new Error('authoritative session check failed');
      if (mode.authoritative === 'undefined') return undefined;
      return base.isConsoleSessionActive(hash);
    },
    peekConsoleSessionActive(hash) {
      if (mode.peek === 'throw') throw new Error('pure session peek failed');
      return base.peekConsoleSessionActive(hash);
    },
  };
  const fixture = createFixture(t, {
    auth,
    registry: approvalTestRegistry(device),
    dispatch: defaultDispatch,
    members: [ADMIN_MEMBER, VIEWER_MEMBER],
  });
  return { fixture, mode };
}

function terminalConnectionAudits(snapshot, deviceId) {
  return snapshot.audits.filter(row =>
    (row.event === 'connection.revoked' || row.event === 'connection.expired') &&
    row.target === deviceId);
}

test('approval.list without cursor fails closed without mutating pending handoffs when authoritative session checks are indeterminate', async t => {
  for (const authoritative of ['throw', 'undefined']) {
    const device = approvalTestDevice();
    const currentHash = sessionHash(SESSION_REVISION);
    const lifetime = lifetimeAuth({ activeHashes: new Set([currentHash]) });
    const { fixture, mode } = createMutableLifetimeApprovalFixture(t, device, lifetime);
    assert.equal(lifetime.callbacks.length, 1, `${authoritative}: invalidation listener bound`);
    const firstId = `conn_auth_${authoritative}_first`;
    const secondId = `conn_auth_${authoritative}_second`;
    fixture.gateway.runTransaction(({ db, now }) => {
      createHandoffTable(fixture, db, now);
      insertLifetimeApprovalPending(db, { requestId: secondId, issuedAt: 2_000 });
      insertLifetimeApprovalPending(db, { requestId: firstId, issuedAt: 1_000 });
      return {};
    });

    const baseline = await send(fixture.gateway, makeRequest({
      body: { action: 'approval.list', payload: {} },
    }));
    assert.equal(baseline.status, 200, `${authoritative}: live baseline succeeds`);
    assert.deepEqual(
      baseline.body.data.items.map(item => item.requestId).sort(),
      [firstId, secondId].sort(),
      `${authoritative}: live baseline lists both pending rows`,
    );

    mode.authoritative = authoritative;
    const before = snapshotApprovalDatabase(fixture);
    assert.equal(
      before.requests.every(row => row.state === 'pending'),
      true,
      `${authoritative}: seeded rows start pending`,
    );
    assert.deepEqual(
      terminalConnectionAudits(before, device.id),
      [],
      `${authoritative}: baseline has no terminal audit`,
    );

    const response = await send(fixture.gateway, makeRequest({
      body: { action: 'approval.list', payload: {} },
    }));
    assert.equal(response.status, 503, `${authoritative}: indeterminate liveness fails closed`);
    assert.deepEqual(response.body, { code: 'unavailable' }, `${authoritative}: unavailable code`);
    assert.equal(Object.hasOwn(response.body, 'data'), false, `${authoritative}: no data`);
    for (const id of [firstId, secondId]) {
      assert.equal(
        JSON.stringify(response.body).includes(id),
        false,
        `${authoritative}: response must not echo ${id}`,
      );
    }

    const after = snapshotApprovalDatabase(fixture);
    assert.deepEqual(after, before, `${authoritative}: fail-closed response mutated state`);
    assert.equal(
      after.requests.every(row => row.state === 'pending'),
      true,
      `${authoritative}: pending rows remain pending`,
    );
    assert.deepEqual(
      terminalConnectionAudits(after, device.id),
      [],
      `${authoritative}: no terminal audit committed`,
    );
    assert.equal(
      after.audits.filter(row => row.event === 'console.denied').length,
      0,
      `${authoritative}: 503 must not append a denied row-mutation audit`,
    );
    for (const value of [currentHash, SESSION_REVISION]) {
      assert.equal(
        JSON.stringify(after.audits).includes(value),
        false,
        `${authoritative}: session hash must not be audited`,
      );
    }
  }
});

test('approval.list without cursor rolls back mixed live and expired handoffs when pure peek throws with authoritative liveness true', async t => {
  const device = approvalTestDevice();
  const currentHash = sessionHash(SESSION_REVISION);
  const lifetime = lifetimeAuth({ activeHashes: new Set([currentHash]) });
  const { fixture, mode } = createMutableLifetimeApprovalFixture(t, device, lifetime);
  assert.equal(lifetime.callbacks.length, 1, 'invalidation listener bound');
  const liveId = 'conn_mixed_live';
  const expiredId = 'conn_mixed_expired';
  fixture.gateway.runTransaction(({ db, now }) => {
    createHandoffTable(fixture, db, now);
    insertLifetimeApprovalPending(db, { requestId: liveId, issuedAt: 2_000 });
    insertLifetimeApprovalPending(db, {
      requestId: expiredId, issuedAt: 1_000, expiresAt: 1,
    });
    return {};
  });
  assert.equal(lifetime.activeHashes.has(currentHash), true, 'authoritative liveness stays true');

  const before = snapshotApprovalDatabase(fixture);
  const seeded = before.requests.filter(row => row.organization_id === 'org-1');
  assert.equal(seeded.length, 2, 'mixed fixture seeds both rows');
  const beforeExpired = seeded.find(row => row.request_id === expiredId);
  const beforeLive = seeded.find(row => row.request_id === liveId);
  assert.equal(beforeExpired.state, 'pending', 'overdue row starts pending before cleanup');
  assert.equal(beforeExpired.expires_at, 1, 'overdue row retains its deadline');
  assert.equal(beforeLive.state, 'pending', 'live row starts pending');
  assert.deepEqual(
    terminalConnectionAudits(before, device.id),
    [],
    'no terminal audit before failure',
  );

  mode.authoritative = 'live';
  mode.peek = 'throw';
  const response = await send(fixture.gateway, makeRequest({
    body: { action: 'approval.list', payload: {} },
  }));
  assert.equal(response.status, 503);
  assert.deepEqual(response.body, { code: 'unavailable' });
  assert.equal(Object.hasOwn(response.body, 'data'), false, 'failed listing returns no data');
  for (const id of [liveId, expiredId]) {
    assert.equal(
      JSON.stringify(response.body).includes(id),
      false,
      `response must not echo ${id}`,
    );
  }

  const after = snapshotApprovalDatabase(fixture);
  assert.deepEqual(after, before, '503 must roll back live and expired row changes');
  const expiredRow = after.requests.find(row =>
    row.organization_id === 'org-1' && row.request_id === expiredId);
  const liveRow = after.requests.find(row =>
    row.organization_id === 'org-1' && row.request_id === liveId);
  assert.equal(expiredRow.state, 'pending', 'expired cleanup must be rolled back');
  assert.equal(expiredRow.reason, null, 'rolled-back row retains no terminal reason');
  assert.equal(liveRow.state, 'pending', 'live row remains pending');
  assert.deepEqual(
    terminalConnectionAudits(after, device.id),
    [],
    'no committed terminal audit',
  );
  assert.equal(
    after.audits.filter(row =>
      row.event === 'console.denied' && row.target === 'approval.list').length,
    0,
    '503 must not append a denied row-mutation audit',
  );
  for (const value of [currentHash, SESSION_REVISION]) {
    assert.equal(
      JSON.stringify(after.audits).includes(value),
      false,
      'session hash must not be audited',
    );
  }
});

function insertUnpagedApprovalRow(db, {
  requestId,
  sessionRevisionHash,
  approvalState = 'pending',
  approverKey = null,
  issuedAt = 1_000,
  expiresAt = 9_999_999_999_999,
}) {
  db.prepare(`
    INSERT INTO console_connection_request
      (organization_id, request_id, device_id, binding, generation, mode, client,
       attempt_id, operator_key, session_revision_hash, state, consent_state,
       approval_state, approver_key, issued_at, expires_at, updated_at)
    VALUES (?, ?, 'device-1', 'binding-1', 1, 'desktop', 'app', ?, ?, ?,
      'pending', 'none', ?, ?, ?, ?, ?)
  `).run(
    'org-1', requestId, randomUUID(), actorKey(VIEWER_MEMBER), sessionRevisionHash,
    approvalState, approverKey, issuedAt, expiresAt, issuedAt,
  );
}

function unpagedApprovalAuth(lifetime) {
  return {
    ...approvalLifetimeAuth(lifetime),
    consoleStepUp: () => ({ verified: true, expiresAt: Date.now() + 120_000 }),
  };
}

function createUnpagedApprovalFixture(t, device, lifetime) {
  return createFixture(t, {
    auth: unpagedApprovalAuth(lifetime),
    registry: approvalTestRegistry(device),
    dispatch: defaultDispatch,
    members: [ADMIN_MEMBER, VIEWER_MEMBER],
  });
}

async function exerciseUnpagedApprovalTerminal(t, action, scenario) {
  const revoke = action === 'approval.revoke';
  const device = approvalTestDevice();
  const currentHash = sessionHash(SESSION_REVISION);
  const liveHash = sessionHash('1'.repeat(32));
  const targetHash = sessionHash('2'.repeat(32));
  const lifetime = lifetimeAuth({
    activeHashes: new Set([currentHash, liveHash, targetHash]),
  });
  const fixture = createUnpagedApprovalFixture(t, device, lifetime);
  assert.equal(lifetime.callbacks.length, 1, `${action}/${scenario}: invalidation bound`);
  const slug = action.replace('.', '_');
  const controlId = `conn_${slug}_control`;
  const targetId = `conn_${slug}_target`;
  fixture.gateway.runTransaction(({ db, now }) => {
    createHandoffTable(fixture, db, now);
    for (const [requestId, sessionRevisionHash, issuedAt] of [
      [controlId, liveHash, 1_000],
      [targetId, targetHash, 2_000],
    ]) {
      insertUnpagedApprovalRow(db, {
        requestId,
        sessionRevisionHash,
        approvalState: revoke ? 'approved' : 'pending',
        approverKey: revoke ? actorKey(ADMIN_MEMBER) : null,
        issuedAt,
      });
    }
    return {};
  });
  const bodyFor = id => ({
    action,
    payload: revoke ? { requestId: id } : { requestId: id, allow: true },
  });

  const control = await send(fixture.gateway, makeRequest({ body: bodyFor(controlId) }));
  assert.equal(control.status, 200, `${action}/${scenario}: live positive control succeeds`);
  const afterControl = snapshotApprovalDatabase(fixture);
  const controlRow = afterControl.requests.find(row =>
    row.organization_id === 'org-1' && row.request_id === controlId);
  assert.ok(controlRow, `${action}/${scenario}: control row persisted`);
  assert.equal(controlRow.state, revoke ? 'revoked' : 'pending');
  if (revoke) {
    assert.equal(controlRow.reason, 'approval-revoked');
  } else {
    assert.equal(controlRow.approval_state, 'approved');
    assert.equal(controlRow.approver_key, actorKey(ADMIN_MEMBER));
  }
  const seededTarget = afterControl.requests.find(row =>
    row.organization_id === 'org-1' && row.request_id === targetId);
  assert.ok(seededTarget, `${action}/${scenario}: target row seeded`);
  assert.equal(seededTarget.state, 'pending');
  assert.equal(seededTarget.approval_state, revoke ? 'approved' : 'pending');
  assert.equal(cursorTerminalAudits(afterControl, device.id, targetId).length, 0);

  if (scenario === 'session-invalid') {
    lifetime.activeHashes.delete(targetHash);
    assert.equal(lifetime.activeHashes.has(liveHash), true);
    assert.equal(lifetime.activeHashes.has(currentHash), true);
  } else {
    fixture.gateway.withDatabase(db => db.prepare(`
      UPDATE console_connection_request SET expires_at = 1
      WHERE organization_id = 'org-1' AND request_id = ?
    `).run(targetId));
  }
  const expectedState = scenario === 'session-invalid' ? 'revoked' : 'expired';
  const expectedReason = scenario === 'session-invalid' ? 'session-invalid' : 'expired';

  const first = await send(fixture.gateway, makeRequest({ body: bodyFor(targetId) }));
  assert.equal(first.status, 409, `${action}/${scenario}: terminal target returns 409`);
  const afterFirst = snapshotApprovalDatabase(fixture);
  const targetRow = afterFirst.requests.find(row =>
    row.organization_id === 'org-1' && row.request_id === targetId);
  assert.equal(targetRow.state, expectedState, `${action}/${scenario}: target state commits`);
  assert.equal(targetRow.reason, expectedReason, `${action}/${scenario}: target reason commits`);
  const terminalAudits = snapshot => cursorTerminalAudits(snapshot, device.id, targetId);
  const firstTerminal = terminalAudits(afterFirst);
  assert.equal(firstTerminal.length, 1, `${action}/${scenario}: exactly one terminal audit`);
  assert.equal(firstTerminal[0].event, `connection.${expectedState}`);
  assert.equal(firstTerminal[0].org, 'org-1');
  assert.equal(firstTerminal[0].target, device.id);
  assert.equal(firstTerminal[0].summary.includes(targetId), true);
  if (scenario === 'session-invalid') {
    assert.equal(firstTerminal[0].summary.includes('session-invalid'), true);
  }

  const replay = await send(fixture.gateway, makeRequest({ body: bodyFor(targetId) }));
  assert.equal(replay.status, 409, `${action}/${scenario}: replay returns 409`);
  const afterReplay = snapshotApprovalDatabase(fixture);
  assert.deepEqual(afterReplay.requests, afterFirst.requests);
  assert.deepEqual(terminalAudits(afterReplay), firstTerminal);
  assert.equal(afterReplay.audits.length, afterFirst.audits.length);
}

test('unpaged approval actions commit terminal reconciliation state and one durable audit', async t => {
  for (const action of ['approval.decide', 'approval.revoke']) {
    for (const scenario of ['session-invalid', 'expired']) {
      await exerciseUnpagedApprovalTerminal(t, action, scenario);
    }
  }
});

function modulePolicyState(fixture) {
  return fixture.gateway.withDatabase(db => ['console_module_policy', 'console_module_personal']
    .map(table => db.prepare(`SELECT * FROM ${table} ORDER BY 1, 2`).all().map(row => ({ ...row }))));
}

function assertDeniedModuleChange(fixture, before, member, code) {
  const rows = inspectAudit(fixture.consoleDb);
  const count = (list, event) => list.filter(row => row.event === event).length;
  assert.equal(rows.length, before.audit.length + 1);
  assert.equal(count(rows, 'console.denied'), count(before.audit, 'console.denied') + 1);
  assert.equal(count(rows, 'modules.change'), count(before.audit, 'modules.change'));
  const last = rows.at(-1);
  assert.deepEqual({ ...last }, {
    id: last.id, org: 'org-1', actor: actorKey(member), at: last.at, event: 'console.denied',
    target: 'modules.change', summary: `code=${code} status=409`,
  });
  assert.deepEqual(modulePolicyState(fixture), before.policy);
}

test('console gateway denies locked module disable with one denied audit and unchanged policy', async t => {
  const fixture = createFixture(t, { dispatch: defaultDispatch });
  const call = (action, payload) => send(fixture.gateway, makeRequest({ body: { action, payload } }));
  const listed = await call('modules.list', {});
  assert.equal(listed.status, 200);
  const locked = listed.body.data.items.find(item => item.enforced || item.reason === 'host-disabled');
  assert.ok(locked, 'expected a locked manifest module');
  const before = { audit: inspectAudit(fixture.consoleDb), policy: modulePolicyState(fixture) };
  const denied = await call('modules.change', {
    version: listed.body.data.version, id: locked.id, kind: 'enabled', value: false,
  });
  assert.equal(denied.status, 409);
  assert.deepEqual(denied.body, { code: 'module-locked' });
  assertDeniedModuleChange(fixture, before, ADMIN_MEMBER, 'module-locked');
  assert.deepEqual((await call('modules.list', {})).body.data, listed.body.data);
});

test('console gateway audits a denied personal change on an enforced module after rollback', async t => {
  const fixture = createFixture(t, { dispatch: defaultDispatch });
  const call = (action, payload) => send(fixture.gateway, makeRequest({ body: { action, payload } }));
  let listed = await call('modules.list', {});
  assert.equal(listed.status, 200);
  let enforced = null;
  for (const item of listed.body.data.items) {
    if (!item.enabled || item.enforced || !item.effective || item.personal !== null) continue;
    const changed = await call('modules.change', {
      version: listed.body.data.version, id: item.id, kind: 'enforced', value: true,
    });
    if (changed.status === 200) { enforced = item.id; listed = changed; break; }
    assert.equal(changed.status, 409);
    assert.equal(changed.body.code, 'module-locked');
  }
  assert.ok(enforced, 'expected an editable optional module to enforce');
  const before = { audit: inspectAudit(fixture.consoleDb), policy: modulePolicyState(fixture) };
  const denied = await call('modules.change', {
    version: listed.body.data.version, id: enforced, kind: 'personal', value: false,
  });
  assert.equal(denied.status, 409);
  assert.deepEqual(denied.body, { code: 'personal-not-allowed' });
  assertDeniedModuleChange(fixture, before, ADMIN_MEMBER, 'personal-not-allowed');
  assert.deepEqual((await call('modules.list', {})).body.data, listed.body.data);
});
