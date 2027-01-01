import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Readable } from 'node:stream';
import { test } from 'node:test';
import { actorKey, CONSOLE_PATH, openConsoleGateway } from './gateway.mjs';
import { connections, deviceConsent } from './connections.mjs';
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
} = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'rete-console-gateway-'));
  const dbPath = join(directory, 'management.sqlite');
  const effectiveConfig = config ?? {
    db: dbPath, origin: ORIGIN, organization: { id: 'org-1', label: 'Org' },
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
