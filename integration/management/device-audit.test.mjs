import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { X509Certificate } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { request } from 'node:https';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createRegistry } from './registry.mjs';
import { makeAuditRecord } from './registry/device-audit-fixture.mjs';
import { startServer } from './server.mjs';
import { admin as fixtureAdmin, device } from './tests/relay-alerts-fixture.mjs';

const path = '/api/management/device-audits';

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'rete-device-audit-'));
  let server;
  t.after(async () => {
    try {
      await server?.close();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
  const openssl = (...args) => execFileSync('openssl', args, { cwd: dir, stdio: 'ignore' });
  openssl('req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2',
    '-subj', '/CN=Synthetic audit CA', '-addext', 'basicConstraints=critical,CA:TRUE',
    '-keyout', 'ca.key', '-out', 'ca.pem');
  await Promise.all([
    writeFile(join(dir, 'index.html'), ''),
    writeFile(join(dir, 'server.ext'), 'subjectAltName=DNS:console.localhost,IP:127.0.0.1\nextendedKeyUsage=serverAuth\n'),
    writeFile(join(dir, 'device.ext'), 'extendedKeyUsage=clientAuth\n'),
  ]);
  for (const name of ['server', 'device', 'other']) {
    openssl('req', '-newkey', 'rsa:2048', '-nodes', '-subj', `/CN=${name}`,
      '-keyout', `${name}.key`, '-out', `${name}.csr`);
    openssl('x509', '-req', '-CA', 'ca.pem', '-CAkey', 'ca.key', '-CAcreateserial', '-days', '2',
      '-in', `${name}.csr`, '-out', `${name}.pem`, '-extfile', name === 'server' ? 'server.ext' : 'device.ext');
  }
  const credentials = {};
  for (const name of ['device', 'other']) {
    credentials[name] = {
      cert: await readFile(join(dir, `${name}.pem`)),
      key: await readFile(join(dir, `${name}.key`)),
    };
  }
  const caPath = join(dir, 'ca.pem');
  const ca = await readFile(caPath);
  const fingerprint = new X509Certificate(credentials.device.cert).fingerprint256.replaceAll(':', '').toLowerCase();
  const pc = { ...device(1), fingerprint };
  const issuer = 'https://localhost';
  const admin = { ...fixtureAdmin, issuer };
  let registry;
  let browserPort;
  let reportPort;

  async function start(syntheticDeviceAudits) {
    await server?.close();
    const sockets = [createServer(), createServer()];
    try {
      await Promise.all(sockets.map(socket => once(socket.listen(0, '127.0.0.1'), 'listening')));
      [browserPort, reportPort] = sockets.map(socket => socket.address().port);
    } finally {
      await Promise.all(sockets.map(socket => new Promise(resolve => socket.close(resolve))));
    }
    server = await startServer({
      origin: `https://console.localhost:${browserPort}`, reportPort,
      tls: { cert: join(dir, 'server.pem'), key: join(dir, 'server.key'), deviceCa: caPath },
      oidc: { issuer, ca: caPath, clientId: 'console', clientSecret: 'fixture' },
      organization: { id: 'org', label: 'Organization' },
      sites: [{ id: pc.site, label: 'Site' }], members: [admin], devices: [pc],
      db: join(dir, 'fleet.sqlite'), ui: dir,
      // File configuration cannot opt in, even if it includes this field.
      syntheticDeviceAudits: true,
    }, {
      syntheticDeviceAudits,
      createAuth: () => ({ member: () => admin }),
      createRegistry: config => (registry = createRegistry(config)),
    });
  }

  function control(action) {
    const { revision } = registry.detail(admin, pc.id).device.reportControl;
    registry.controlReport(admin, pc.id, { action, revision });
  }

  function send(body, { certificate = 'device', browser = false, url = path, method = 'POST', headers = {} } = {}) {
    const payload = typeof body === 'string' ? body : JSON.stringify(body);
    const port = browser ? browserPort : reportPort;
    return new Promise((resolve, reject) => {
      const req = request({
        hostname: '127.0.0.1', port, ca, agent: false, ...credentials[certificate],
        path: url, method,
        headers: {
          Host: `${browser ? 'console.localhost' : '127.0.0.1'}:${port}`,
          'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload), ...headers,
        },
      }, async res => {
        try {
          resolve([res.statusCode, JSON.parse(Buffer.concat(await Array.fromAsync(res)).toString())]);
        } catch (error) {
          reject(error);
        }
      });
      req.on('error', reject);
      req.end(payload);
    });
  }
  return { start, control, send, pc };
}

test('synthetic mTLS audits require explicit opt-in and persist across restarts', async t => {
  const { start, control, send, pc } = await fixture(t);
  const first = makeAuditRecord();
  const batch = { id: pc.id, generation: pc.generation, first: 1, records: [first] };
  const denied = [403, { code: 'forbidden' }];
  const missing = [404, { code: 'not-found' }];
  const invalid = [400, { code: 'invalid-audit' }];

  await start();
  assert.deepEqual(await send(batch), missing);
  await start('true');
  assert.deepEqual(await send(batch), missing);
  await start(true);
  assert.deepEqual(await send(batch, { browser: true, headers: { Cookie: 'session=admin' } }), missing);
  assert.deepEqual(await send(batch, { certificate: 'other' }), denied);
  await assert.rejects(send(batch, { certificate: null }), { code: /^(ERR_SSL_|ECONNRESET$)/ });
  for (const headers of [{ Cookie: 'session=admin' }, { Authorization: 'Bearer fixture' },
    { Origin: 'https://console.localhost' }]) {
    assert.deepEqual(await send(batch, { headers }), denied);
  }
  assert.deepEqual(await send(batch, { method: 'PUT' }), missing);
  assert.deepEqual(await send(batch, { url: path + '?' }), invalid);
  assert.deepEqual(await send({ ...batch, id: 'unregistered' }), denied);
  assert.deepEqual(await send({ ...batch, generation: pc.generation + 1 }), denied);
  assert.deepEqual(await send({ ...batch, id: null }), invalid);
  assert.deepEqual(await send(`{"id":"other",${JSON.stringify(batch).slice(1)}`), invalid);
  assert.deepEqual(await send({ ...batch, records: [{ ...first, extra: 'synthetic' }] }), invalid);
  control('suspend');
  assert.deepEqual(await send(batch), denied);
  control('resume');
  assert.deepEqual(await send(batch), [200, { accepted: 1, duplicate: 0, next: 2, head: first.hash }]);

  await start(true);
  assert.deepEqual(await send(batch), [200, { accepted: 0, duplicate: 1, next: 2, head: first.hash }]);
  const conflicting = makeAuditRecord(first.previous, { timestamp: first.timestamp + 1 });
  assert.deepEqual(await send({ ...batch, records: [conflicting] }), [409, { code: 'audit-conflict' }]);
  const second = makeAuditRecord(first.hash);
  assert.deepEqual(await send({ ...batch, first: 3, records: [second] }), [409, { code: 'audit-gap' }]);
  assert.deepEqual(await send({ ...batch, first: 2, records: [second] }),
    [200, { accepted: 1, duplicate: 0, next: 3, head: second.hash }]);
});
