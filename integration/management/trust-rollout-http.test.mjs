import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { X509Certificate } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { request } from 'node:https';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { startServer } from './server.mjs';

const api = '/api/management';
const endpoint = api + '/trust-rollout';
const rollout = {
  organizationId: 'org', revision: 2, previousKeyId: 'a'.repeat(32), targetKeyId: 'b'.repeat(32),
};
const observation = { organizationId: 'org', revision: 2, keyId: rollout.targetKeyId };

async function availablePorts() {
  const sockets = [createServer(), createServer()];
  try {
    await Promise.all(sockets.map(socket => once(socket.listen(0, '127.0.0.1'), 'listening')));
    return sockets.map(socket => socket.address().port);
  } finally {
    await Promise.all(sockets.map(socket => new Promise(resolve => socket.close(resolve))));
  }
}

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'rete-trust-rollout-'));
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
    '-subj', '/CN=Trust rollout test CA', '-addext', 'basicConstraints=critical,CA:TRUE',
    '-keyout', 'ca.key', '-out', 'ca.pem');
  await writeFile(join(dir, 'index.html'), '');
  for (const [name, extensions] of [
    ['server', 'subjectAltName=DNS:console.localhost,IP:127.0.0.1\nextendedKeyUsage=serverAuth\n'],
    ['device', 'extendedKeyUsage=clientAuth\n'],
  ]) {
    await writeFile(join(dir, name + '.ext'), extensions);
    openssl('req', '-newkey', 'rsa:2048', '-nodes', '-subj', '/CN=' + name,
      '-keyout', name + '.key', '-out', name + '.csr');
    openssl('x509', '-req', '-CA', 'ca.pem', '-CAkey', 'ca.key', '-CAcreateserial', '-days', '2',
      '-in', name + '.csr', '-out', name + '.pem', '-extfile', name + '.ext');
  }
  const [port, reportPort] = await availablePorts();
  const host = 'console.localhost:' + port;
  const issuer = 'https://localhost';
  const members = ['admin', 'viewer'].map(role => ({
    issuer, id: role, subject: role, label: role, role, sites: ['s1'],
  }));
  const [ca, cert, key] = await Promise.all(
    ['ca.pem', 'device.pem', 'device.key'].map(name => readFile(join(dir, name))),
  );
  const fingerprint = new X509Certificate(cert).fingerprint256.replaceAll(':', '').toLowerCase();
  const config = {
    origin: 'https://' + host, reportPort, ui: dir, db: join(dir, 'fleet.sqlite'),
    tls: { cert: join(dir, 'server.pem'), key: join(dir, 'server.key'), deviceCa: join(dir, 'ca.pem') },
    organization: { id: 'org', label: 'Organization' },
    oidc: { issuer, ca: join(dir, 'ca.pem'), clientId: 'console', clientSecret: 'fixture' },
    sites: [{ id: 's1', label: 'Site' }], members,
    devices: [{ id: 'pc1', name: 'PC 1', site: 's1', fingerprint, generation: 1 }],
  };
  async function start(trustRollout) {
    await server?.close();
    server = await startServer({ ...config, ...(trustRollout && { trustRollout }) }, {
      createAuth: () => ({ member: req => members.find(member => req.headers.cookie === 'session=' + member.id) }),
    });
  }
  function exchange(options, body) {
    return new Promise((resolve, reject) => {
      const req = request({ hostname: '127.0.0.1', ca, agent: false, ...options }, async res => {
        try {
          assert.equal(res.headers['content-type'], 'application/json');
          const bytes = Buffer.concat(await Array.fromAsync(res));
          resolve({ status: res.statusCode, body: JSON.parse(bytes.toString()) });
        } catch (error) {
          reject(error);
        }
      });
      req.on('error', reject);
      req.end(body);
    });
  }
  function browser(path, { role = 'admin', scope, method = 'GET', body } = {}) {
    return exchange({ port, path, method, headers: {
      Host: host, Cookie: 'session=' + role,
      ...(scope !== undefined && { 'X-Rete-Scope-Revision': scope }),
      ...(body !== undefined && { 'Content-Length': Buffer.byteLength(body) }),
    } }, body);
  }
  function report(body) {
    return exchange({ port: reportPort, path: api + '/reports', method: 'POST', cert, key, headers: {
      'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body),
    } }, body);
  }
  return { start, browser, report };
}

test('trust rollout GET and device reports enforce scope, schema and legacy compatibility over HTTPS', async t => {
  const { start, browser, report } = await fixture(t);
  const expectError = (response, status, code, label) =>
    assert.deepEqual(response, { status, body: { code } }, label);
  async function scopeFor(role) {
    const session = await browser(api + '/me', { role });
    assert.equal(session.status, 200);
    assert.match(session.body.scopeRevision, /^[a-f0-9]{64}$/);
    return session.body.scopeRevision;
  }
  const legacy = { id: 'pc1', generation: 1, sequence: 1, os: 'linux', version: '1.0.0' };
  const observed = { ...legacy, trustObservation: observation };
  const accepted = { status: 200, body: { accepted: true } };
  const encode = JSON.stringify;

  await start(rollout);
  let scope = await scopeFor('admin');
  expectError(await browser(endpoint), 403, 'forbidden', 'missing scope');
  expectError(await browser(endpoint, { scope: '0'.repeat(64) }), 403, 'forbidden', 'wrong scope');
  expectError(await browser(endpoint, { role: 'viewer', scope: await scopeFor('viewer') }),
    403, 'forbidden', 'viewer with valid scope');
  for (const query of ['?extra=1', '?offset=0&offset=0', '?offset=00', '?offset=1', '?offset=20']) {
    expectError(await browser(endpoint + query, { scope }), 400, 'invalid-query', query);
  }
  expectError(await browser(endpoint, { scope, body: '{}' }), 400, 'invalid-query');
  expectError(await browser(endpoint, { scope, method: 'POST' }), 404, 'not-found');

  const counts = { target: 0, previous: 0, unexpected: 0, unreported: 0, stale: 0, suspended: 0, outage: 0 };
  async function expectRollout(revision, status) {
    const response = await browser(endpoint + '?offset=0', { scope });
    assert.equal(response.status, 200);
    const { asOf, items } = response.body;
    assert.equal(asOf, new Date(asOf).toISOString());
    const receivedAt = status === 'target' ? items[0].receivedAt : null;
    if (status === 'target') assert.equal(receivedAt, new Date(receivedAt).toISOString());
    assert.deepEqual(response.body, {
      scopeRevision: scope, asOf, revision, offset: 0, total: status ? 1 : 0,
      counts: status ? { ...counts, [status]: 1 } : counts,
      items: status ? [{ id: 'pc1', site: 's1', generation: 1, status, receivedAt }] : [],
    });
  }
  await expectRollout(2, 'unreported');
  for (const body of [
    '{', encode({ ...legacy, extra: true }), encode({ ...legacy, sequence: 0 }),
    ...[null, [], {}, { ...observation, extra: true }, { ...observation, keyId: 'B'.repeat(32) },
      { ...observation, revision: 0 }, { ...observation, organizationId: 'bad org' },
    ].map(trustObservation => encode({ ...legacy, trustObservation })),
    encode(legacy).replace('{', '{"sequence":1,'),
    encode(observed).replace('{', '{"trustObservation":null,'),
    encode(observed).replace('"keyId":', '"keyId":"invalid","keyId":'),
    encode(observed).replace('"revision":', '"revi\\u0073ion":2,"revision":'),
  ]) {
    expectError(await report(body), 400, 'invalid-report', body);
  }
  expectError(await report(encode({ ...observed, trustObservation: { ...observation, organizationId: 'other' } })),
    403, 'forbidden');
  expectError(await report(encode({ ...observed, trustObservation: { ...observation, revision: 1 } })),
    409, 'invalid-trust-revision');
  assert.deepEqual(await report(encode(observed)), accepted);
  expectError(await report(encode(observed)), 409, 'invalid-sequence');
  await expectRollout(2, 'target');

  await start(rollout);
  scope = await scopeFor('admin');
  await expectRollout(2, 'target');
  assert.deepEqual(await report(encode({ ...legacy, sequence: 2 })), accepted);
  await expectRollout(2, 'unreported');

  assert.deepEqual(await report(encode({
    ...observed, sequence: 3,
    preflight: { arch: 'arm64', requiredMiB: 256, space: 'enough',
      session: 'wayland', capture: 'approval-required', input: 'unknown' },
  })), accepted);
  await expectRollout(2, 'target');
  await start();
  scope = await scopeFor('admin');
  await expectRollout(null);
  expectError(await report(encode({ ...observed, sequence: 4 })), 403, 'forbidden');
  assert.deepEqual(await report(encode({ ...legacy, sequence: 4 })), accepted);
  await start(rollout);
  scope = await scopeFor('admin');
  await expectRollout(2, 'unreported');
});
