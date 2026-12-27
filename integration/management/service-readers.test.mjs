import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { get } from 'node:https';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { startServer } from './server.mjs';
import { validId } from './server/config.mjs';
import { hasServiceBearer, SERVICE_INVENTORY_PATH, serviceInventoryRoute, validateServiceReaders } from './server/service-readers.mjs';

function fixture() {
  const token = randomBytes(32).toString('hex');
  const principal = {
    id: 'reader',
    organizationId: 'org',
    siteId: 'site',
    groupId: 'a'.repeat(64),
    permission: 'inventory:read',
    expiresAt: '2030-01-01T00:00:00.000Z',
  };
  const reader = { ...principal, tokenSha256: createHash('sha256').update(token).digest('hex') };
  return { reader, principal, authorization: [`Bearer ${token}`] };
}

function validate(readers) {
  validateServiceReaders(readers, 'org', new Set(['site']), validId);
}

test('browser HTTPS checks credentials beyond 1000 headers and retains the byte limit', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'rete-reader-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const cert = join(dir, 'server.pem');
  const key = join(dir, 'server.key');
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
    '-subj', '/CN=console.localhost', '-addext', 'basicConstraints=critical,CA:TRUE',
    '-addext', 'subjectAltName=DNS:console.localhost,IP:127.0.0.1', '-keyout', key, '-out', cert],
  { stdio: 'ignore' });
  await writeFile(join(dir, 'index.html'), '');
  const sockets = [createServer(), createServer()];
  const [port, reportPort] = await Promise.all(sockets.map(async socket => {
    await once(socket.listen(0, '127.0.0.1'), 'listening');
    return socket.address().port;
  })).finally(() => Promise.all(sockets.map(socket => new Promise(resolve => socket.close(resolve)))));
  const { reader, authorization: [bearer] } = fixture();
  reader.expiresAt = new Date(Date.now() + 3600000).toISOString();
  const host = `console.localhost:${port}`;
  const server = await startServer({
    origin: `https://${host}`, reportPort, tls: { cert, key, deviceCa: cert },
    ui: dir, db: join(dir, 'fleet.sqlite'), organization: { id: 'org', label: 'Org' },
    oidc: { issuer: 'https://localhost', ca: cert, clientId: 'console', clientSecret: 'fixture' },
    sites: [{ id: 'site', label: 'Site' }], members: [], devices: [], serviceReaders: [reader],
  }, {
    createAuth: () => ({}),
    createRegistry: () => ({ serviceInventory: () => ({ items: [] }), serviceDenied() {}, close() {} }),
  });
  t.after(() => server.close());
  const ca = await readFile(cert);
  async function status(...fields) {
    const req = get({ hostname: '127.0.0.1', port, ca, agent: false, path: SERVICE_INVENTORY_PATH,
      headers: ['Host', host, ...fields] });
    const [res] = await once(req, 'response');
    res.resume();
    return res.statusCode;
  }
  const padding = Array(1000).fill(['X', '1']).flat();
  assert.equal(await status(...padding, 'Authorization', bearer), 200);
  assert.equal(await status('Authorization', bearer, ...padding, 'Authorization', bearer), 401);
  assert.equal(await status('Authorization', bearer, ...padding, 'Cookie', 'session=test'), 401);
  assert.equal(await status('Authorization', bearer, 'X', 'a'.repeat(8192)), 431);
});

test('service reader configuration validates its shape, scope, expiry and uniqueness', () => {
  const { reader } = fixture();
  validate(undefined);
  validate([]);
  validate([reader]);
  for (const readers of [
    null,
    Array(1),
    Array(33).fill(reader),
    [reader, { ...reader }],
    [reader, { ...reader, id: 'other' }],
    [{ ...reader, extra: true }],
    [{ ...reader, id: 'bad id' }],
    [{ ...reader, organizationId: 'other' }],
    [{ ...reader, siteId: 'other' }],
    [{ ...reader, groupId: 'A'.repeat(64) }],
    [{ ...reader, tokenSha256: 'short' }],
    [{ ...reader, permission: 'inventory:write' }],
    [{ ...reader, expiresAt: '2030-02-30T00:00:00.000Z' }],
    [{ ...reader, expiresAt: '2030-01-01T00:00:00Z' }],
  ]) {
    assert.throws(() => validate(readers), /^Error: Invalid configuration: serviceReaders$/);
  }
});

async function request(route, headersDistinct, method = 'GET', params = new URLSearchParams()) {
  let status;
  let body;
  await route({ method, headersDistinct }, {
    setHeader() {},
    writeHead(value) { status = value; },
    end(value) { body = JSON.parse(value); },
  }, params);
  return { status, body };
}

test('inventory accepts one bearer and hands the registry only the principal and parsed query', async () => {
  const { reader, principal, authorization } = fixture();
  const params = new URLSearchParams('device=sample&device=duplicate');
  const page = { total: 0, items: [], nextCursor: null };
  const route = serviceInventoryRoute({
    serviceInventory(actual, query) {
      assert.equal(Object.hasOwn(actual, 'tokenSha256'), false);
      assert.deepEqual(actual, principal);
      assert.equal(query, params);
      return page;
    },
  }, [reader], () => Date.parse(principal.expiresAt) - 1);
  assert.deepEqual(await request(route, { authorization, 'content-length': ['0'] }, 'GET', params), {
    status: 200, body: page,
  });
});

test('inventory audits rejected credentials and request envelopes before responding', async () => {
  const { reader, principal, authorization } = fixture();
  const denied = [];
  let now = Date.parse(principal.expiresAt) - 1;
  const route = serviceInventoryRoute({ serviceDenied: value => denied.push(value) }, [reader], () => now);
  for (const [headers, expected] of [
    [{}, null],
    [{ authorization: fixture().authorization }, null],
    [{ authorization: [...authorization, ...authorization] }, null],
    [{ authorization, cookie: [''] }, principal],
    [{ authorization, origin: ['null'] }, principal],
    [{ authorization, 'transfer-encoding': ['chunked'] }, principal],
    [{ authorization, 'content-length': ['1'] }, principal],
  ]) {
    assert.deepEqual(await request(route, headers), { status: 401, body: { code: 'unauthenticated' } });
    const actual = denied.shift();
    assert.equal(actual !== null && Object.hasOwn(actual, 'tokenSha256'), false);
    assert.deepEqual(actual, expected);
  }
  now += 1;
  assert.equal((await request(route, { authorization })).status, 401);
  assert.deepEqual(denied, [principal]);
});

test('inventory disables unconfigured routes and rejects removed or replaced credentials', async () => {
  const { reader, authorization } = fixture();
  const registry = {
    serviceDenied: value => assert.equal(value, null),
    serviceInventory: () => ({}),
  };
  const route = serviceInventoryRoute(registry, [reader], () => 0);
  const replacement = fixture();
  reader.tokenSha256 = replacement.reader.tokenSha256;
  assert.equal((await request(route, { authorization })).status, 200);
  assert.equal((await request(route, { authorization }, 'POST')).status, 404);
  assert.equal((await request(serviceInventoryRoute({}, []), { authorization })).status, 404);
  assert.equal((await request(serviceInventoryRoute(registry, [reader]), { authorization })).status, 401);
  assert.equal(hasServiceBearer({ headersDistinct: { authorization, cookie: [''] } }), true);
});

test('inventory fails closed when denial audit fails and preserves fixed query errors', async () => {
  const { reader, authorization } = fixture();
  const route = serviceInventoryRoute({
    async serviceDenied() { throw new Error('synthetic failure'); },
    serviceInventory() { throw Object.assign(new Error('synthetic failure'), { status: 400, code: 'cursor-expired' }); },
  }, [reader], () => 0);
  assert.deepEqual(await request(route, {}), { status: 503, body: { code: 'unavailable' } });
  assert.deepEqual(await request(route, { authorization }), { status: 400, body: { code: 'cursor-expired' } });
});
