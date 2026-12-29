import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { X509Certificate } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { request } from 'node:https';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { startServer } from './server.mjs';

const api = '/api/management';
const endpoint = api + '/trust-rollout';
const rollout = {
  organizationId: 'org', revision: 2, previousKeyId: 'a'.repeat(32), targetKeyId: 'b'.repeat(32),
};
const observation = { organizationId: 'org', revision: 2, keyId: rollout.targetKeyId };

const deviceId = number => 'pc' + String(number).padStart(2, '0');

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
  const dir = await mkdtemp(join(tmpdir(), 'rete-trust-rollout-filtered-'));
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
    sites: ['s1', 's2'].map(id => ({ id, label: id })), members,
    devices: [
      { id: 'pc00', name: 'PC at s2', site: 's2', fingerprint: '0'.repeat(64), generation: 1 },
      ...Array.from({ length: 42 }, (_, index) => ({
        id: deviceId(index + 1), name: 'PC ' + (index + 1), site: 's1', generation: 1,
        fingerprint: index === 0 ? fingerprint : (index + 1).toString(16).padStart(64, '0'),
      })),
    ].reverse(),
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
  function browser(path, { role = 'admin', scope } = {}) {
    return exchange({ port, path, headers: {
      Host: host, Cookie: 'session=' + role,
      ...(scope !== undefined && { 'X-Rete-Scope-Revision': scope }),
    } });
  }
  function report(body) {
    return exchange({ port: reportPort, path: api + '/reports', method: 'POST', cert, key, headers: {
      'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body),
    } }, body);
  }
  return { start, browser, report, dbPath: config.db };
}

test('trust rollout status filters the authorized fleet before pagination over HTTPS', async t => {
  const { start, browser, report, dbPath } = await fixture(t);
  await start(rollout);
  const session = await browser(api + '/me');
  assert.equal(session.status, 200);
  let scope = session.body.scopeRevision;
  assert.match(scope, /^[a-f0-9]{64}$/);
  const read = query => browser(endpoint + query, { scope });
  const invalid = { status: 400, body: { code: 'invalid-query' } };
  const forbidden = { status: 403, body: { code: 'forbidden' } };

  assert.deepEqual(await browser(endpoint + '?status=target'), forbidden);
  assert.deepEqual(await browser(endpoint + '?status=target', { scope: '0'.repeat(64) }), forbidden);
  const viewer = await browser(api + '/me', { role: 'viewer' });
  assert.equal(viewer.status, 200);
  assert.deepEqual(await browser(endpoint + '?status=target',
    { role: 'viewer', scope: viewer.body.scopeRevision }), forbidden);
  const body = JSON.stringify({
    id: 'pc01', generation: 1, sequence: 1, os: 'linux', version: '1.0.0', trustObservation: observation,
  });
  assert.deepEqual(await report(body), { status: 200, body: { accepted: true } });
  const db = new DatabaseSync(dbPath);
  t.after(() => db.close());
  const audits = () => db.prepare(
    'SELECT revision, "offset", returned_count FROM trust_rollout_read_audit ORDER BY rowid',
  ).all().map(row => ({ ...row }));
  for (const query of [
    '?status', '?status=', '?status=Target', '?status=%20target', '?status=other',
    '?status=target&status=target', '?status=target&%73tatus=previous',
    '?status=target&extra=1', '?status=target&offset=0&offset=0',
    '?status=target&offset=', '?status=target&offset=00', '?status=target&offset=20',
    '?offset=20&status=previous',
  ]) assert.deepEqual(await read(query), invalid, query);
  assert.deepEqual(audits(), []);
  const counts = { target: 1, previous: 0, unexpected: 0, unreported: 42, stale: 0, suspended: 0, outage: 0 };
  const row = (id, status = 'unreported', receivedAt = null) => ({
    id, site: 's1', generation: 1, status, receivedAt,
  });
  const secondSiteDevice = { ...row('pc00'), site: 's2' };
  const unreported = [secondSiteDevice, ...Array.from({ length: 41 }, (_, index) => row(deviceId(index + 2)))];
  const legacy = await read('');
  const { asOf, items } = legacy.body;
  assert.equal(legacy.status, 200);
  assert.equal(asOf, new Date(asOf).toISOString());
  const receivedAt = items[1].receivedAt;
  assert.equal(receivedAt, new Date(receivedAt).toISOString());
  const target = row('pc01', 'target', receivedAt);
  assert.deepEqual(legacy.body, {
    scopeRevision: scope, asOf, revision: 2, counts, total: 43, offset: 0, items: [secondSiteDevice, target, ...unreported.slice(1, 19)],
  });
  async function expectFiltered(query, status, offset, expectedItems, revision = 2) {
    const response = await read(query);
    assert.equal(response.status, 200, query);
    const { asOf } = response.body;
    assert.equal(asOf, new Date(asOf).toISOString());
    const expectedCounts = revision === null
      ? { ...counts, target: 0, unreported: 0 } : counts;
    assert.deepEqual(response.body, {
      scopeRevision: scope, asOf, revision, counts: expectedCounts, total: revision === null ? 0 : 43,
      status, matched: expectedCounts[status], offset, items: expectedItems,
    }, query);
  }
  await expectFiltered('?status=target', 'target', 0, [target]);
  await expectFiltered('?status=unreported&offset=0', 'unreported', 0, unreported.slice(0, 20));
  await expectFiltered('?offset=20&status=unreported', 'unreported', 20, unreported.slice(20, 40));
  await expectFiltered('?status=unreported&offset=40', 'unreported', 40, unreported.slice(40));
  await expectFiltered('?status=previous', 'previous', 0, []);
  const recorded = [[0, 20], [0, 1], [0, 20], [20, 20], [40, 2], [0, 0]]
    .map(([offset, returned_count]) => ({ revision: 2, offset, returned_count }));
  assert.deepEqual(audits(), recorded);
  db.exec(`CREATE TRIGGER fail_filtered_audit BEFORE INSERT ON trust_rollout_read_audit
    BEGIN SELECT RAISE(ABORT, 'fixture audit failure'); END`);
  assert.deepEqual(await read('?status=target'), { status: 503, body: { code: 'unavailable' } });
  assert.deepEqual(audits(), recorded);
  db.exec('DROP TRIGGER fail_filtered_audit');
  await start();
  const disabled = await browser(api + '/me');
  assert.equal(disabled.status, 200);
  scope = disabled.body.scopeRevision;
  await expectFiltered('?offset=0&status=target', 'target', 0, [], null);
  assert.deepEqual(await read('?offset=20&status=target'), invalid);
  assert.deepEqual(audits(), [...recorded, { revision: null, offset: 0, returned_count: 0 }]);
});
