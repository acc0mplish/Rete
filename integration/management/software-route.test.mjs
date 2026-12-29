import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import test from 'node:test';
import {
  browserQueryRouteFor, createSoftwareReader, softwarePreviewSession,
} from './server/software-preview.mjs';

const origin = 'https://console.localhost';
const deviceId = 'fixture-device';
const productId = 'fixture-editor';

function routeFixture(dependencies = {
  syntheticSoftwarePreview: true,
  softwarePreviewProfile: {
    mode: 'synthetic', organizationId: 'real-org', policy: 'allow', moduleDecision: 'Allow',
    reportingEnabled: true, inventoryConsent: true, consentRevision: 1,
    allowedProducts: new Set([productId]),
  },
}) {
  const reader = createSoftwareReader(dependencies);
  const member = { id: 'admin', issuer: 'https://issuer.localhost', subject: 'admin' };
  const state = {
    member, login: 'a'.repeat(32), role: 'admin', organizationId: 'real-org', scopeRevision: 'real-scope',
  };
  const auth = { member: () => state.member, sessionRevision: () => state.login };
  const registry = {
    me: principal => ({
      principal: { id: principal.id, role: state.role },
      permissions: { organization: state.role === 'admin', clients: state.role === 'admin' },
      organization: { id: state.organizationId },
      scopeRevision: state.scopeRevision,
    }),
  };

  function request(url, method, body, headers) {
    const raw = typeof body === 'string' ? body : JSON.stringify(body);
    const req = Readable.from([Buffer.from(raw)]);
    req.method = method;
    req.url = url;
    req.headersDistinct = Object.fromEntries(Object.entries({
      origin: [origin], 'content-type': ['application/json'], cookie: ['session=fixture-session'],
      'x-rete-scope-revision': ['real-scope'], 'x-rete-session-revision': ['a'.repeat(32)], ...headers,
    }).filter(([, value]) => value !== undefined));
    req.headers = Object.fromEntries(Object.entries(req.headersDistinct).map(([key, value]) => [key, value[0]]));
    return req;
  }

  async function send(endpoint, { body = {}, method = 'POST', headers, suffix = '' } = {}) {
    const path = '/api/management/software-' + endpoint;
    const req = request(path + suffix, method, body, headers);
    let status;
    let result;
    const res = {
      setHeader() {},
      writeHead(code) { status = code; },
      end(value) { result = JSON.parse(value); },
    };
    try {
      await browserQueryRouteFor(path)(auth, registry, origin, req, res, path, reader);
    } catch (error) {
      if (!Number.isInteger(error.status)) throw error;
      return { status: error.status, body: { code: error.code } };
    }
    return { status, body: result };
  }

  function me(headers) {
    const req = request('/api/management/me', 'GET', {}, headers);
    return softwarePreviewSession(reader, req, state.member, registry.me(state.member), state.login);
  }

  return { send, me };
}

test('software preview is disabled by default and uses an explicit dependency', async () => {
  for (const dependencies of [{}, { syntheticSoftwarePreview: 'true' }]) {
    const { send, me } = routeFixture(dependencies);
    assert.equal(Object.hasOwn(me(), 'softwarePreviewSupported'), false);
    for (const endpoint of ['list', 'detail', 'posture']) {
      assert.deepEqual(await send(endpoint, { headers: { cookie: undefined } }),
        { status: 404, body: { code: 'not-found' } });
    }
  }
});

test('software routes project the reported and pending fixtures and compare the approved baseline', async () => {
  const { send, me } = routeFixture();
  assert.equal(me().softwarePreviewSupported, true);
  const expected = {
    status: 200,
    body: { scopeRevision: 1, items: [
      { deviceId, status: 'reported' }, { deviceId: 'fixture-pending', status: 'unreported' },
      { deviceId: 'fixture-rejected', status: 'rejected' },
    ] },
  };
  const failed = { deviceId: 'fixture-failed', status: 'reported' };
  assert.deepEqual(await send('list'), { status: 200, body: {
    scopeRevision: 1, items: [...expected.body.items, failed],
  } });
  const rejected = { deviceId: 'fixture-rejected' };
  assert.deepEqual((await send('detail', { body: rejected })).body.row,
    { ...rejected, status: 'rejected', snapshot: null });
  const invalid = (await send('posture', { body: { ...rejected, productId } })).body;
  assert.deepEqual([invalid.status, invalid.reason], ['unknown', 'invalid-report']);
  const failure = (await send('posture', { body: { deviceId: failed.deviceId, productId } })).body;
  assert.deepEqual([failure.status, failure.failure, failure.recheck], ['noncompliant', 'verification-failed', 'required']);
  assert.equal((await send('detail', { body: { deviceId: 'fixture-excluded' } })).body.row, null);
  assert.deepEqual(await send('list', { body: { productId, version: '1.2.0' } }), expected);
  const detail = await send('detail', { body: { deviceId } });
  assert.equal(detail.status, 200);
  const snapshot = detail.body.row.snapshot;
  assert.equal(snapshot.generation, 1);
  assert.deepEqual(snapshot.software, [{ productId, version: '1.2.0' }]);
  assert.deepEqual(await send('detail', { body: { deviceId: 'fixture-absent' } }),
    { status: 200, body: { scopeRevision: 1, row: null } });
  const posture = await send('posture', { body: { deviceId, productId } });
  assert.deepEqual(posture, { status: 200, body: {
    organizationId: 'fixture-org', scopeRevision: 'fixture-scope', approvalRevision: 'fixture-baseline',
    deviceId, productId, status: 'compliant', reason: 'approved-version', version: '1.2.0',
    observedAt: snapshot.observedAt, failure: null, recheck: 'unknown', reboot: 'unknown', activity: 'unknown',
  } });
  const pending = await send('posture', { body: { deviceId: 'fixture-pending', productId } });
  assert.equal(pending.status, 200);
  assert.equal(pending.body.reason, 'not-reported');
  const denied = await send('posture', { body: { deviceId, productId: 'fixture-denied' } });
  assert.equal(denied.status, 200);
  assert.equal(denied.body.reason, 'not-allowed');
  assert.equal(denied.body.version, null);
});

test('software routes enforce exact paths, methods and flat JSON request fields', async () => {
  const { send } = routeFixture();
  assert.equal((await send('list', { method: 'GET' })).status, 404);
  for (const [endpoint, options] of [
    ['list', { suffix: '?' }],
    ['list', { headers: { 'content-type': ['text/plain'] } }],
    ['list', { body: null }],
    ['list', { body: [] }],
    ['list', { body: { productId } }],
    ['list', { body: { productId, version: 1 } }],
    ['list', { body: '{"productId":"fixture-editor","version":"1","version":"2"}' }],
    ['list', { body: { method: 'detail' } }],
    ['detail', { body: { deviceId: 'real-device' } }],
    ['detail', { body: { deviceId, productId } }],
    ['posture', { body: { deviceId } }],
    ['posture', { body: { deviceId, productId, scopeRevision: 'fixture-scope' } }],
  ]) {
    assert.deepEqual(await send(endpoint, options), { status: 400, body: { code: 'invalid-query' } });
  }
});
