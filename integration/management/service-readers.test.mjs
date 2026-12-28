import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { get } from 'node:https';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { startServer } from './server.mjs';
import { validId } from './server/config.mjs';
import {
  hasServiceBearer, SERVICE_INVENTORY_PATH, SERVICE_POLICY_PATH, SERVICE_WATCHES_PATH,
  serviceInventoryRoute, servicePolicyRoute, serviceWatchesRoute, validateServiceReaders,
} from './server/service-readers.mjs';

function fixture(permission = 'inventory:read', id = 'reader') {
  const token = randomBytes(32).toString('hex');
  const principal = {
    id,
    organizationId: 'org',
    siteId: 'site',
    groupId: 'a'.repeat(64),
    permission,
    expiresAt: '2030-01-01T00:00:00.000Z',
  };
  const reader = { ...principal, tokenSha256: createHash('sha256').update(token).digest('hex') };
  return { reader, principal, authorization: [`Bearer ${token}`] };
}

function validate(readers) {
  validateServiceReaders(readers, 'org', new Set(['site']), validId);
}

test('browser HTTPS isolates service routes and checks credentials beyond 1000 headers', async t => {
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
  const watch = fixture('report-watches:read', 'watch-reader');
  const policy = fixture('policy-evidence:read', 'policy-reader');
  reader.expiresAt = new Date(Date.now() + 3600000).toISOString();
  watch.reader.expiresAt = reader.expiresAt;
  policy.reader.expiresAt = reader.expiresAt;
  const optedIn = fixture('inventory:read', 'feature-reader');
  optedIn.reader.expiresAt = reader.expiresAt;
  optedIn.reader.featureFilter = true;
  const dbPath = join(dir, 'fleet.sqlite');
  const host = `console.localhost:${port}`;
  const server = await startServer({
    origin: `https://${host}`, reportPort, tls: { cert, key, deviceCa: cert },
    ui: dir, db: dbPath, organization: { id: 'org', label: 'Org' },
    oidc: { issuer: 'https://localhost', ca: cert, clientId: 'console', clientSecret: 'fixture' },
    sites: [{ id: 'site', label: 'Site' }], members: [], devices: [],
    serviceReaders: [reader, watch.reader, policy.reader, optedIn.reader],
  }, { createAuth: () => ({}) });
  t.after(() => server.close());
  const ca = await readFile(cert);
  async function response(path, ...fields) {
    const req = get({ hostname: '127.0.0.1', port, ca, agent: false, path,
      headers: ['Host', host, ...fields] });
    const [res] = await once(req, 'response');
    return res;
  }
  async function status(path, ...fields) {
    const res = await response(path, ...fields);
    res.resume();
    return res.statusCode;
  }
  const padding = Array(1000).fill(['X', '1']).flat();
  const routes = [
    [SERVICE_INVENTORY_PATH, bearer],
    [SERVICE_WATCHES_PATH, watch.authorization[0]],
    [SERVICE_POLICY_PATH, policy.authorization[0]],
  ];
  for (const [path, accepted] of routes) {
    assert.equal(await status(path, ...padding, 'Authorization', accepted), 200);
    assert.equal(await status(path, 'Authorization', accepted, ...padding, 'Authorization', accepted), 401);
    assert.equal(await status(path, 'Authorization', accepted, ...padding, 'Cookie', 'session=test'), 401);
    for (const [otherPath, rejected] of routes) {
      if (path !== otherPath) assert.equal(await status(path, 'Authorization', rejected), 401);
    }
    assert.equal(await status(path, 'Authorization', accepted, 'X', 'a'.repeat(8192)), 431);
  }
  assert.equal(await status(SERVICE_WATCHES_PATH, 'Cookie', 'session=test'), 401);
  assert.equal(await status(SERVICE_POLICY_PATH, 'Cookie', 'session=test'), 401);
  assert.equal(await status('/api/management/report-watches/sample',
    'Authorization', watch.authorization[0], 'Cookie', 'session=test'), 401);

  const audit = new DatabaseSync(dbPath, { readOnly: true });
  t.after(() => audit.close());
  const path = `${SERVICE_INVENTORY_PATH}?feature=terminal&featureStatus=available`;
  const denied = await response(path, 'Authorization', bearer);
  assert.equal(denied.statusCode, 403);
  assert.deepEqual(JSON.parse(Buffer.concat(await Array.fromAsync(denied))), { code: 'forbidden' });
  const row = audit.prepare('SELECT result, returned_count FROM service_inventory_audit WHERE service_id = ? ORDER BY rowid DESC LIMIT 1')
    .get(reader.id);
  assert.deepEqual({ ...row }, { result: 'denied', returned_count: 0 });

  const accepted = await response(path, 'Authorization', optedIn.authorization[0]);
  assert.equal(accepted.statusCode, 200);
  assert.deepEqual(JSON.parse(Buffer.concat(await Array.fromAsync(accepted))), { total: 0, items: [], nextCursor: null });
});

test('service reader configuration validates its shape, scope, expiry and uniqueness', () => {
  const { reader } = fixture();
  const watch = fixture('report-watches:read', 'watch-reader').reader;
  const policy = fixture('policy-evidence:read', 'policy-reader').reader;
  validate(undefined);
  validate([]);
  validate([reader]);
  validate([{ ...reader, featureFilter: true }]);
  validate([reader, watch, policy]);
  validate([reader, watch, { ...policy, policyChangeFilter: true }]);
  for (const readers of [
    null,
    Array(1),
    Array(33).fill(reader),
    [reader, { ...reader }],
    [reader, { ...reader, id: 'other' }],
    [reader, { ...watch, id: reader.id }],
    [reader, { ...watch, tokenSha256: reader.tokenSha256 }],
    [reader, watch, { ...policy, id: watch.id }],
    [reader, watch, { ...policy, tokenSha256: reader.tokenSha256 }],
    [{ ...reader, extra: true }],
    [{ ...reader, featureFilter: true, extra: true }],
    ...[false, 'true', 1, null, undefined].map(featureFilter => [{ ...reader, featureFilter }]),
    [{ ...watch, featureFilter: true }],
    [{ ...policy, featureFilter: true }],
    [{ ...reader, policyChangeFilter: true }],
    [{ ...watch, policyChangeFilter: true }],
    [{ ...policy, policyChangeFilter: true, featureFilter: true }],
    [{ ...policy, policyChangeFilter: true, [Symbol('extra')]: true }],
    [Object.defineProperty({ ...policy }, 'policyChangeFilter', { value: true })],
    ...[false, 'true', 1, null, undefined].map(policyChangeFilter => [{ ...policy, policyChangeFilter }]),
    [{ ...reader, id: 'bad id' }],
    [{ ...reader, organizationId: 'other' }],
    [{ ...reader, siteId: 'other' }],
    [{ ...reader, groupId: 'A'.repeat(64) }],
    [{ ...reader, tokenSha256: 'short' }],
    [{ ...reader, permission: 'inventory:write' }],
    [{ ...reader, permission: ['inventory:read', 'report-watches:read'] }],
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

test('report watches passes only the watch principal and returns the watch DTO', async () => {
  const inventory = fixture();
  const { reader, principal, authorization } = fixture('report-watches:read', 'watch-reader');
  const item = {
    id: 'sample',
    generation: 1,
    operationId: 'ee798ce4-f68d-43ad-a922-f7bf45f70145',
    state: 'waiting',
    startedAt: '2029-01-01T00:00:00.000Z',
    expiresAt: '2029-01-01T00:15:00.000Z',
    finishedAt: null,
    sequence: null,
  };
  const params = new URLSearchParams({ device: item.id, operationId: item.operationId, cursor: 'opaque' });
  const denied = [];
  const route = serviceWatchesRoute({
    serviceWatches(actual, query) {
      assert.deepEqual(actual, principal);
      assert.equal(query, params);
      return { total: 1, items: [{ ...item, revision: 'hidden', canCancel: true }], nextCursor: null, extra: true };
    },
    serviceWatchDenied: value => denied.push(value),
  }, [inventory.reader, reader], () => Date.parse(principal.expiresAt) - 1);
  assert.deepEqual(await request(route, { authorization }, 'GET', params), {
    status: 200, body: { total: 1, items: [item], nextCursor: null },
  });
  assert.deepEqual(await request(route, { authorization: inventory.authorization }), {
    status: 401, body: { code: 'unauthenticated' },
  });
  assert.deepEqual(await request(route, { authorization }, 'POST'), {
    status: 404, body: { code: 'not-found' },
  });
  assert.equal((await request(serviceWatchesRoute({}, [inventory.reader]), { authorization })).status, 404);
  assert.equal((await request(serviceInventoryRoute({}, [reader]), { authorization })).status, 404);
  assert.deepEqual(denied, [null]);
});

test('report watches rejects invalid envelopes and fails closed on audit failure', async () => {
  const { reader, principal, authorization } = fixture('report-watches:read', 'watch-reader');
  const denied = [];
  let now = Date.parse(principal.expiresAt) - 1;
  const route = serviceWatchesRoute({
    serviceWatches() { throw Object.assign(new Error('synthetic failure'), { status: 400, code: 'invalid-query' }); },
    serviceWatchDenied(value) { denied.push(value); },
  }, [reader], () => now);
  assert.deepEqual(await request(route, { authorization }), { status: 400, body: { code: 'invalid-query' } });
  for (const headers of [
    { authorization: authorization.map(value => value.replace('Bearer ', 'Bearer  ')) },
    { authorization, origin: ['null'] },
    { authorization, 'transfer-encoding': ['chunked'] },
    { authorization, 'content-length': ['1'] },
  ]) {
    assert.equal((await request(route, headers)).status, 401);
  }
  now += 1;
  assert.equal((await request(route, { authorization })).status, 401);
  assert.deepEqual(denied, [null, principal, principal, principal, principal]);
  const failing = serviceWatchesRoute({
    async serviceWatchDenied() { throw new Error('synthetic audit failure'); },
  }, [reader], () => now);
  assert.deepEqual(await request(failing, { authorization }), { status: 503, body: { code: 'unavailable' } });
});

test('policy evidence forwards the scoped query and exposes only the requested DTO fields', async () => {
  const { reader, principal, authorization } = fixture('policy-evidence:read', 'policy-reader');
  const terminal = {
    version: 1, local: 'allow', effective: 'deny',
    receivedAt: '2029-01-01T00:00:00.000Z', different: true,
  };
  const clipboard = { ...terminal, effective: 'allow', different: false };
  const items = [
    { id: 'first', generation: 1, terminal, clipboard },
    { id: 'second', generation: 2, terminal: null, clipboard: null },
  ];
  const params = new URLSearchParams('device=first&cursor=opaque');
  const route = servicePolicyRoute({
    servicePolicy(actual, query) {
      assert.deepEqual(actual, principal);
      assert.equal(query, params);
      return {
        total: 3,
        items: [
          { ...items[0], sequence: 10, terminal: { ...terminal, sequence: 10 },
            clipboard: { ...clipboard, module: 'clipboard.text-image' } },
          { ...items[1], groupId: principal.groupId, change: 'terminal:lower' },
        ],
        nextCursor: 'next',
        extra: true,
      };
    },
  }, [reader], () => 0);
  assert.deepEqual(await request(route, { authorization }, 'GET', params), {
    status: 200, body: { total: 3, items, nextCursor: 'next' },
  });
});

test('policy evidence forwards explicit change opt-in and returns only the matching change label', async () => {
  const { reader, principal, authorization } = fixture('policy-evidence:read', 'policy-reader');
  const params = new URLSearchParams('module=clipboard.text-image&change=incomparable&device=sample&cursor=opaque');
  const change = 'clipboard.text-image:incomparable';
  const item = { id: 'sample', generation: 1, terminal: null, clipboard: null };
  const route = servicePolicyRoute({
    servicePolicy(actual, query) {
      assert.deepEqual(actual, { ...principal, policyChangeFilter: true });
      assert.equal(query, params);
      return { total: 1, items: [{ ...item, change, previous: { sequence: 2 }, groupId: principal.groupId }],
        nextCursor: null, settings: true };
    },
  }, [{ ...reader, policyChangeFilter: true }], () => 0);
  assert.deepEqual(await request(route, { authorization }, 'GET', params), {
    status: 200, body: { total: 1, items: [{ ...item, change }], nextCursor: null },
  });
});

test('policy evidence rejects the whole page when any requested change label is missing or wrong', async () => {
  const { reader, authorization } = fixture('policy-evidence:read', 'policy-reader');
  const params = new URLSearchParams('module=terminal&change=lower');
  const item = { id: 'sample', generation: 1, terminal: null, clipboard: null };
  for (const incorrect of [
    item,
    { ...item, change: 'terminal:changed' },
    { ...item, change: 'clipboard.text-image:lower' },
    { ...item, change: ['terminal:lower'] },
    Object.assign(Object.create({ change: 'terminal:lower' }), item),
  ]) {
    const route = servicePolicyRoute({
      servicePolicy: () => ({ total: 2, items: [{ ...item, change: 'terminal:lower' }, incorrect], nextCursor: null }),
    }, [{ ...reader, policyChangeFilter: true }], () => 0);
    assert.deepEqual(await request(route, { authorization }, 'GET', params), {
      status: 503, body: { code: 'unavailable' },
    });
  }
});

test('policy evidence audits rejected envelopes and skips audit for disabled routes and methods', async () => {
  const { reader, principal, authorization } = fixture('policy-evidence:read', 'policy-reader');
  const inventory = fixture();
  const watch = fixture('report-watches:read', 'watch-reader');
  const denied = [];
  const registry = { servicePolicyDenied: value => denied.push(value) };
  let now = Date.parse(principal.expiresAt) - 1;
  const route = servicePolicyRoute(registry, [reader, inventory.reader, watch.reader], () => now);
  for (const [headers, expected] of [
    [{ cookie: ['session=test'] }, null],
    [{ authorization: inventory.authorization }, null],
    [{ authorization: watch.authorization }, null],
    [{ authorization: [...authorization, ...authorization] }, null],
    [{ authorization, cookie: [''] }, principal],
    [{ authorization, origin: ['null'] }, principal],
    [{ authorization, 'transfer-encoding': ['chunked'] }, principal],
    [{ authorization, 'content-length': ['1'] }, principal],
  ]) {
    assert.deepEqual(await request(route, headers), { status: 401, body: { code: 'unauthenticated' } });
    assert.deepEqual(denied.splice(0), [expected]);
  }
  now += 1;
  assert.equal((await request(route, { authorization })).status, 401);
  assert.deepEqual(denied.splice(0), [principal]);
  assert.equal((await request(route, { authorization }, 'POST')).status, 404);
  assert.equal((await request(servicePolicyRoute(registry, [inventory.reader]), { authorization })).status, 404);
  assert.deepEqual(denied, []);
});

test('policy evidence maps registry errors and fails closed on both audit paths', async () => {
  const { reader, authorization } = fixture('policy-evidence:read', 'policy-reader');
  for (const [status, code, responseCode] of [
    [400, 'invalid-query', 'invalid-query'],
    [400, 'cursor-expired', 'cursor-expired'],
    [401, 'hidden', 'unauthenticated'],
    [403, 'hidden', 'forbidden'],
    [503, 'hidden', 'unavailable'],
  ]) {
    const route = servicePolicyRoute({
      servicePolicy() { throw Object.assign(new Error('synthetic failure'), { status, code }); },
    }, [reader], () => 0);
    assert.deepEqual(await request(route, { authorization }), { status, body: { code: responseCode } });
  }

  const route = servicePolicyRoute({
    servicePolicy() { throw new Error('synthetic audit failure'); },
    servicePolicyDenied() { throw new Error('synthetic audit failure'); },
  }, [reader], () => 0);
  for (const headers of [{ authorization }, {}]) {
    assert.deepEqual(await request(route, headers), { status: 503, body: { code: 'unavailable' } });
  }
});
