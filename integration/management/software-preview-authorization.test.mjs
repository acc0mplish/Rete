import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import test from 'node:test';
import {
  browserQueryRouteFor, createSoftwareReader, softwarePreviewSession,
} from './server/software-preview.mjs';

const origin = 'https://console.localhost';

function routeFixture() {
  const state = {
    member: { id: 'admin', issuer: 'https://issuer.localhost', subject: 'admin' },
    login: 'a'.repeat(32), role: 'admin', organizationId: 'real-org', scopeRevision: 'real-scope',
  };
  const reader = createSoftwareReader({
    syntheticSoftwarePreview: true,
    softwarePreviewProfile: {
      mode: 'synthetic', organizationId: state.organizationId, policy: 'allow', moduleDecision: 'Allow',
      reportingEnabled: true, inventoryConsent: true, consentRevision: 1,
      allowedProducts: new Set(['fixture-editor']),
    },
  });
  const auth = { member: () => state.member, sessionRevision: () => state.login };
  const registry = {
    me: member => ({
      principal: { id: member.id, role: state.role },
      permissions: { organization: state.role === 'admin', clients: state.role === 'admin' },
      organization: { id: state.organizationId },
      scopeRevision: state.scopeRevision,
    }),
  };
  function request(path, headers, duringBody) {
    const req = Readable.from((function* () {
      duringBody?.();
      yield Buffer.from('{}');
    })());
    req.method = 'POST';
    req.url = path;
    req.headersDistinct = {
      origin: [origin], 'content-type': ['application/json'], cookie: ['session=fixture-session'],
      'x-rete-scope-revision': ['real-scope'], 'x-rete-session-revision': ['a'.repeat(32)], ...headers,
    };
    req.headers = { cookie: req.headersDistinct.cookie?.[0], 'content-type': 'application/json' };
    return req;
  }

  async function send(endpoint, { headers, duringBody, handler = reader } = {}) {
    const path = '/api/management/software-' + endpoint;
    let status;
    let body;
    const res = {
      setHeader() {},
      writeHead(code) { status = code; },
      end(value) { body = JSON.parse(value); },
    };
    try {
      await browserQueryRouteFor(path)(auth, registry, origin, request(path, headers, duringBody), res, path, handler);
    } catch (error) {
      if (!Number.isInteger(error.status)) throw error;
      return { status: error.status, body: { code: error.code } };
    }
    return { status, body };
  }

  const me = headers => softwarePreviewSession(reader, request('/api/management/me', headers), state.member,
    registry.me(state.member), state.login);
  return { state, send, reader, me };
}

test('software preview requires browser cookie, real login, same origin and current admin scope', async () => {
  const { state, me, send } = routeFixture();
  for (const headers of [
    { origin: undefined }, { origin: ['https://other.localhost'] }, { origin: [origin, origin] },
    { 'x-rete-scope-revision': undefined }, { 'x-rete-scope-revision': ['fixture-scope'] },
    { 'x-rete-scope-revision': ['real-scope', 'real-scope'] },
  ]) {
    assert.equal((await send('list', { headers })).status, 403);
  }
  for (const headers of [{ cookie: undefined }, { authorization: ['Bearer fixture'] }]) {
    assert.equal(Object.hasOwn(me(headers), 'softwarePreviewSupported'), false);
    assert.equal((await send('list', { headers })).status, 401);
  }
  state.login = null;
  assert.equal(Object.hasOwn(me(), 'softwarePreviewSupported'), false);
  assert.equal((await send('list')).status, 401);
  state.login = 'a'.repeat(32);
  state.role = 'viewer';
  assert.equal(Object.hasOwn(me(), 'softwarePreviewSupported'), false);
  for (const endpoint of ['list', 'detail', 'posture']) {
    assert.deepEqual(await send(endpoint), { status: 403, body: { code: 'forbidden' } });
  }
});

test('software route discards requests when identity, organization, role or scope changes during JSON read', async () => {
  for (const [change, status, code] of [
    [state => { state.login = 'b'.repeat(32); }, 409],
    [state => { state.member = { ...state.member, id: 'other-admin' }; }, 409],
    [state => { state.organizationId = 'other-org'; }, 403, 'forbidden'],
    [state => { state.role = 'viewer'; }, 403],
    [state => { state.scopeRevision = 'new-scope'; }, 403],
    [state => { state.member = null; }, 401],
  ]) {
    const { state, send, reader } = routeFixture();
    const handler = { ...reader, list: () => assert.fail('stale request reached software reader') };
    const response = await send('list', { duringBody: () => change(state), handler });
    assert.equal(response.status, status);
    if (code) assert.deepEqual(response.body, { code });
  }
});

test('software route discards results if authorization changes at reader handoff', async () => {
  const { state, send, reader } = routeFixture();
  const handler = {
    ...reader,
    list(body) {
      const result = reader.list(body);
      state.role = 'viewer';
      return result;
    },
  };
  assert.deepEqual(await send('list', { handler }), { status: 403, body: { code: 'forbidden' } });
});

test('same admin and scope with a replacement cookie cannot reuse a previous preview', async () => {
  const { state, send } = routeFixture();
  const header = 'x-rete-session-revision';
  for (const value of [undefined, [''], ['fixture-login'], [state.login, state.login]]) {
    assert.deepEqual(await send('list', { headers: { [header]: value } }),
      { status: 400, body: { code: 'invalid-query' } });
  }
  assert.equal((await send('list')).status, 200);
  state.login = 'b'.repeat(32);
  for (const endpoint of ['list', 'detail', 'posture']) {
    const headers = { cookie: ['session=replacement'] };
    assert.deepEqual(await send(endpoint, { headers }), { status: 409, body: { code: 'stale-session' } });
  }
  assert.equal((await send('list', { headers: { [header]: [state.login] } })).status, 200);
});
