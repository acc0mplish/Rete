import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { browserQueryRouteFor } from './server/software-preview.mjs';

const origin = 'https://console.localhost:9443';
const login = 'a'.repeat(32);
const revision = 'b'.repeat(64);
const target = { id: 'direct', revision: '12345678-1234-1234-1234-123456789abc' };
const path = '/api/management/support-stop';

function fixture() {
  let stops = 0;
  const preview = { list: () => [], stop: () => { stops++; return []; } };
  const access = { preview, revision, id: 'admin' };
  return {
    stops: () => stops,
    auth: { member: () => ({ id: 'admin' }), sessionRevision: () => login },
    registry: { supportPreview: () => access },
  };
}

function request(f, { route = path, method = 'POST', url = route, headers = {}, body = JSON.stringify(target),
  beforeBody = () => {} } = {}) {
  const req = Object.assign(new PassThrough(), { url, method, headers: {
    cookie: 'session=fixture', 'content-type': 'application/json',
  }, headersDistinct: {
    origin: [origin], 'content-type': ['application/json'],
    'x-rete-session-revision': [login], 'x-rete-scope-revision': [revision], ...headers,
  } });
  const result = {};
  const res = {
    setHeader() {},
    writeHead(status) { result.status = status; },
    end(value) { result.body = JSON.parse(value); },
  };
  const pending = browserQueryRouteFor(route)(f.auth, f.registry, origin, req, res, route);
  beforeBody();
  req.end(body);
  return pending.then(() => result);
}

test('support routes default off and reject invalid origin, authentication, scope and body', async () => {
  const f = fixture();
  assert.equal((await request({ ...f, registry: {} })).status, 404);
  assert.equal((await request(f, { method: 'GET' })).status, 404);
  for (const [options, code] of [
    [{ headers: { origin: ['https://elsewhere.invalid'] } }, 'forbidden'],
    [{ headers: { origin: [origin, origin] } }, 'forbidden'],
    [{ headers: { authorization: ['Bearer fixture'] } }, 'unauthenticated'],
    [{ headers: { 'x-rete-session-revision': ['c'.repeat(32)] } }, 'stale-session'],
    [{ headers: { 'x-rete-scope-revision': ['c'.repeat(64)] } }, 'forbidden'],
    [{ url: path + '?extra=1' }, 'invalid-query'],
    [{ body: JSON.stringify({ ...target, generation: 1 }) }, 'invalid-query'],
    [{ body: '{"id":"relay","id":"direct","revision":"' + target.revision + '"}' }, 'invalid-query'],
  ]) await assert.rejects(request(f, options), { code });
  assert.equal(f.stops(), 0);
  const route = '/api/management/support-list';
  for (const body of ['[]', 'null', '{', '{"id":1,"id":2}']) {
    await assert.rejects(request(f, { route, body }), { code: 'invalid-query' });
  }
  assert.deepEqual(await request(f, { route, body: ' { } ' }),
    { status: 200, body: { scopeRevision: revision, items: [] } });
  assert.equal((await request(f)).status, 200);
  assert.equal(f.stops(), 1);
});

test('role loss and resolver replacement while reading a stop body prevent mutation', async () => {
  const f = fixture();
  const original = f.registry.supportPreview;
  await assert.rejects(request(f, { beforeBody() { f.registry.supportPreview = () => undefined; } }),
    { code: 'forbidden' });
  f.registry.supportPreview = original;
  await assert.rejects(request(f, {
    beforeBody() { f.registry.supportPreview = () => ({ ...original(), preview: {} }); },
  }), { code: 'stale-session' });
  assert.equal(f.stops(), 0);
});
