import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import test from 'node:test';
import { RequestError } from '../server/http.mjs';
import { dispatch } from './dispatch.mjs';
import { openConsoleGateway } from './gateway.mjs';

const ORIGIN = 'https://console.example.test';
const REVISION = 'a'.repeat(32);

function isForbidden(error) {
  return error instanceof RequestError && error.status === 403 && error.code === 'forbidden';
}

function fixtureRegistry(overrides = {}) {
  return {
    consoleAccess() {
      return { ok: true };
    },
    employeeDevices() {
      return { devices: [] };
    },
    ...overrides,
  };
}

test('dispatch restricts employee actions to the explicit allowlist', () => {
  const member = { id: 'member-1' };
  const registry = fixtureRegistry();
  const ctx = {
    member,
    registry,
    now: 1,
    session: { duty: { role: 'employee' } },
  };
  assert.deepEqual(dispatch(ctx, 'employee.list', {}), { devices: [] });
  assert.deepEqual(dispatch(ctx, 'access.self', {}), { ok: true });
  for (const action of ['directory.list', 'telemetry.read', 'jobs.run', 'shell.delete']) {
    assert.throws(() => dispatch(ctx, action, {}), isForbidden, action);
  }
});

test('dispatch requires the reports grant for delegate telemetry and denies employee extras', () => {
  const member = { id: 'member-1' };
  const registry = fixtureRegistry();
  const delegate = reports => ({
    member,
    registry,
    now: 1,
    session: { duty: { role: 'delegate', grants: reports ? ['reports'] : [] } },
  });
  assert.throws(() => dispatch(delegate(false), 'telemetry.read', {}), isForbidden);
  assert.throws(() => dispatch({
    member,
    registry,
    now: 1,
    session: { duty: { role: 'employee', grants: ['reports'] } },
  }, 'telemetry.read', {}), isForbidden);
  assert.deepEqual(dispatch(delegate(true), 'employee.list', {}), { devices: [] });
});

test('dispatch leaves ordinary users and existing admins unrestricted', () => {
  const member = { id: 'member-1' };
  const registry = fixtureRegistry();
  assert.deepEqual(dispatch({ member, registry, now: 1 }, 'access.self', {}), { ok: true });
  assert.deepEqual(dispatch({
    member,
    registry,
    now: 1,
    admin: true,
    session: { duty: { role: 'employee' } },
  }, 'access.self', {}), { ok: true });
});

test('dispatch reads the reports grant only from the session duty grants array', () => {
  const member = { id: 'member-1' };
  const registry = fixtureRegistry();
  const speculative = {
    member,
    registry,
    now: 1,
    grants: ['reports'],
    role: 'delegate',
    authority: { grants: ['reports'] },
    session: {
      grants: ['reports'],
      permissions: ['reports'],
      principal: { grants: ['reports'] },
      duty: { role: 'delegate', permissions: ['reports'] },
    },
  };
  assert.throws(() => dispatch(speculative, 'telemetry.read', {}), isForbidden);
  assert.throws(() => dispatch({
    ...speculative,
    session: { duty: { role: 'delegate', grants: new Set(['reports']) } },
  }, 'telemetry.read', {}), isForbidden);
  assert.throws(() => dispatch({
    ...speculative,
    session: { duty: { role: 'delegate', grants: { reports: true } } },
  }, 'telemetry.read', {}), isForbidden);
  try {
    dispatch({
      ...speculative,
      session: { duty: { role: 'delegate', grants: ['reports'] } },
    }, 'telemetry.read', {});
  } catch (error) {
    assert.equal(isForbidden(error), false);
  }
});

test('dispatch registers policy for admins only without granting it by role', () => {
  const member = { id: 'member-1' };
  const registry = fixtureRegistry();
  assert.throws(() => dispatch({ member, registry, now: 1 }, 'policy.list', {}), isForbidden);
  assert.throws(() => dispatch({
    member,
    registry,
    now: 1,
    session: { duty: { role: 'employee' } },
  }, 'policy.list', {}), isForbidden);
  assert.throws(() => dispatch({
    member,
    registry,
    now: 1,
    session: { duty: { role: 'delegate', grants: ['reports'] } },
  }, 'policy.list', {}), isForbidden);
  assert.throws(() => dispatch({
    member,
    registry,
    now: 1,
    session: { duty: { role: 'admin' } },
  }, 'policy.list', {}), isForbidden);
  assert.throws(
    () => dispatch({ member, registry, now: 1, admin: true }, 'policy.list', {}),
    error => error instanceof RequestError && error.status === 500 && error.code === 'database-unavailable',
  );
});

test('employee.list revalidates assignment and rejects malformed payloads', () => {
  const member = { id: 'member-1' };
  const registry = fixtureRegistry({
    employeeDevices() {
      throw new RequestError(403, 'forbidden');
    },
  });
  const ctx = { member, registry, now: 1, session: { duty: { role: 'employee' } } };
  assert.throws(() => dispatch(ctx, 'employee.list', {}), isForbidden);
  assert.throws(() => dispatch({ ...ctx, registry: fixtureRegistry() }, 'employee.list', { site: 's1' }),
    error => error instanceof RequestError && error.status === 400);
});

function consoleRequest(body, session) {
  const text = JSON.stringify(body);
  const bytes = Buffer.byteLength(text);
  const req = Readable.from([Buffer.from(text)]);
  Object.assign(req, {
    method: 'POST',
    url: '/api/management/console',
    headers: { 'content-type': 'application/json', 'content-length': String(bytes) },
    headersDistinct: {
      origin: [ORIGIN],
      'content-type': ['application/json'],
      'content-length': [String(bytes)],
      'x-rete-session-revision': [REVISION],
      'x-rete-scope-revision': [session.scopeRevision],
    },
  });
  return req;
}

function consoleResponse() {
  return {
    statusCode: 200,
    headers: {},
    body: '',
    headersSent: false,
    writableEnded: false,
    destroyed: false,
    setHeader(name, value) {
      this.headers[name.toLowerCase()] = value;
    },
    getHeader(name) {
      return this.headers[name.toLowerCase()];
    },
    writeHead(status, headers = {}) {
      this.statusCode = status;
      this.headers = { ...this.headers, ...headers };
      this.headersSent = true;
      return this;
    },
    write(chunk) {
      this.body += String(chunk);
      return true;
    },
    end(chunk) {
      if (chunk !== undefined) this.body += String(chunk);
      this.writableEnded = true;
    },
  };
}

function gatewayFixture(stepUp) {
  const member = { id: 'member-1', issuer: 'issuer', subject: 'subject', role: 'admin' };
  const session = {
    organization: { id: 'org-1' },
    principal: { id: member.id, role: 'admin' },
    permissions: { organization: true },
    scopeRevision: 'scope-1',
    duty: { role: 'employee' },
  };
  const auth = {
    member() {
      return member;
    },
    sessionRevision() {
      return REVISION;
    },
    ...(stepUp === undefined ? {} : { consoleStepUp: stepUp }),
  };
  const registry = {
    me() {
      return session;
    },
  };
  return { auth, registry, session };
}

test('gateway captures normalized step-up assurance after validation', async () => {
  let seen = null;
  const { auth, registry, session } = gatewayFixture(() => ({
    verified: true,
    expiresAt: 123456789,
    internal: 'must-not-leak',
  }));
  const gateway = openConsoleGateway({
    auth,
    registry,
    config: { db: ':memory:', origin: ORIGIN },
    dispatch(ctx) {
      seen = ctx.stepUp;
      return { ok: true };
    },
  });
  try {
    const res = consoleResponse();
    await gateway.route(consoleRequest({ action: 'employee.list', payload: {} }, session), res);
    assert.equal(res.statusCode, 200, res.body);
    assert.deepEqual(seen, { verified: true, expiresAt: 123456789 });
    assert.deepEqual(Object.keys(seen), ['verified', 'expiresAt']);
    assert.equal(res.body.includes('internal'), false);
    assert.equal(res.body.includes('stepUp'), false);
  } finally {
    gateway.close();
  }
});

test('gateway defaults unverified step-up and does not call it for invalid bodies', async () => {
  let calls = 0;
  let seen = null;
  const { auth, registry, session } = gatewayFixture(() => {
    calls += 1;
    return { verified: 'yes', expiresAt: 'soon', internal: true };
  });
  const gateway = openConsoleGateway({
    auth,
    registry,
    config: { db: ':memory:', origin: ORIGIN },
    dispatch(ctx) {
      seen = ctx.stepUp;
      return null;
    },
  });
  try {
    const invalid = consoleResponse();
    await assert.rejects(
      () => gateway.route(consoleRequest({ action: 'employee.list' }, session), invalid),
      error => error instanceof RequestError && error.status === 400,
    );
    assert.equal(calls, 0);
    const res = consoleResponse();
    await gateway.route(consoleRequest({ action: 'employee.list', payload: {} }, session), res);
    assert.equal(res.statusCode, 200, res.body);
    assert.deepEqual(seen, { verified: false, expiresAt: null });
    assert.equal(calls, 1);
  } finally {
    gateway.close();
  }
});
