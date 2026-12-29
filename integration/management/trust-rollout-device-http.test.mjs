import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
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
const target = 'zZ-_' + 'x'.repeat(60);
const firstPage = ['A', ...Array.from({ length: 19 }, (_, i) => 'pc' + String(i).padStart(2, '0'))];
const rollout = {
  organizationId: 'org', revision: 2, previousKeyId: 'a'.repeat(32), targetKeyId: 'b'.repeat(32),
};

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
  const dir = await mkdtemp(join(tmpdir(), 'rete-trust-rollout-device-'));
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
    '-subj', '/CN=Trust rollout device test CA', '-addext', 'basicConstraints=critical,CA:TRUE',
    '-keyout', 'ca.key', '-out', 'ca.pem');
  await writeFile(join(dir, 'index.html'), '');
  await writeFile(join(dir, 'server.ext'),
    'subjectAltName=DNS:console.localhost,IP:127.0.0.1\nextendedKeyUsage=serverAuth\n');
  openssl('req', '-newkey', 'rsa:2048', '-nodes', '-subj', '/CN=server',
    '-keyout', 'server.key', '-out', 'server.csr');
  openssl('x509', '-req', '-CA', 'ca.pem', '-CAkey', 'ca.key', '-CAcreateserial', '-days', '2',
    '-in', 'server.csr', '-out', 'server.pem', '-extfile', 'server.ext');
  const [port, reportPort] = await availablePorts();
  const host = 'console.localhost:' + port;
  const issuer = 'https://localhost';
  const members = ['admin', 'viewer'].map(role => ({
    issuer, id: role, subject: role, label: role, role, sites: ['s1'],
  }));
  const ca = await readFile(join(dir, 'ca.pem'));
  const dbPath = join(dir, 'fleet.sqlite');
  server = await startServer({
    origin: 'https://' + host, reportPort, ui: dir, db: dbPath, trustRollout: rollout,
    tls: { cert: join(dir, 'server.pem'), key: join(dir, 'server.key'), deviceCa: join(dir, 'ca.pem') },
    organization: { id: 'org', label: 'Organization' },
    oidc: { issuer, ca: join(dir, 'ca.pem'), clientId: 'console', clientSecret: 'fixture' },
    sites: ['s1', 's2'].map(id => ({ id, label: id })), members,
    devices: [target, ...firstPage].map((id, index) => ({
      id, name: id, site: id === target ? 's2' : 's1', generation: 1,
      fingerprint: (index + 1).toString(16).padStart(64, '0'),
    })),
  }, {
    createAuth: () => ({ member: req => members.find(member => req.headers.cookie === 'session=' + member.id) }),
  });

  function browser(path, { role = 'admin', scope } = {}) {
    return new Promise((resolve, reject) => {
      const req = request({ hostname: '127.0.0.1', port, path, ca, agent: false, headers: {
        Host: host, Cookie: 'session=' + role,
        ...(scope !== undefined && { 'X-Rete-Scope-Revision': scope }),
      } }, async res => {
        try {
          assert.equal(res.headers['content-type'], 'application/json');
          const bytes = Buffer.concat(await Array.fromAsync(res));
          resolve({ status: res.statusCode, body: JSON.parse(bytes.toString()) });
        } catch (error) {
          reject(error);
        }
      });
      req.on('error', reject);
      req.end();
    });
  }
  return { browser, dbPath };
}

test('trust rollout HTTPS device lookup is exact, scope checked and independent of pagination', async t => {
  const { browser, dbPath } = await fixture(t);
  async function scopeFor(role) {
    const session = await browser(api + '/me', { role });
    assert.equal(session.status, 200);
    assert.match(session.body.scopeRevision, /^[a-f0-9]{64}$/);
    return session.body.scopeRevision;
  }
  const scope = await scopeFor('admin');
  const viewerScope = await scopeFor('viewer');
  const read = query => browser(endpoint + query, { scope });
  const query = '?device=' + target;
  const forbidden = { status: 403, body: { code: 'forbidden' } };
  assert.deepEqual(await browser(endpoint + query), forbidden);
  assert.deepEqual(await browser(endpoint + query, { scope: viewerScope }), forbidden);
  for (const id of ['A', target]) {
    assert.deepEqual(await browser(endpoint + '?device=' + id, { role: 'viewer', scope: viewerScope }), forbidden);
  }

  const invalid = { status: 400, body: { code: 'invalid-query' } };
  for (const malformed of [
    '?device', '?device=', '?device=%20A', '?device=A%0A', '?device=A%00', '?device=A%2FB',
    '?device=%ED%95%9C', '?device=' + target + 'x',
    query + '&device=' + target, query + '&%64evice=A',
    query + '&status=unreported', '?status=unreported&device=' + target,
    query + '&offset=0', '?offset=0&device=' + target, query + '&offset=20', query + '&offset=',
    query + '&extra=1',
  ]) assert.deepEqual(await read(malformed), invalid, malformed);

  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const audits = () => db.prepare(
      'SELECT revision, "offset", returned_count FROM trust_rollout_read_audit ORDER BY rowid',
    ).all().map(row => [row.revision, row.offset, row.returned_count]);
    assert.deepEqual(audits(), []);
    const columns = db.prepare('PRAGMA table_info(trust_rollout_read_audit)').all().map(row => row.name);
    assert.deepEqual(columns, ['organization_id', 'actor_hash', 'role', 'recorded_at', 'revision', 'offset', 'returned_count']);

    const counts = { target: 0, previous: 0, unexpected: 0, unreported: 21, stale: 0, suspended: 0, outage: 0 };
    const row = id => ({ id, site: id === target ? 's2' : 's1', generation: 1, status: 'unreported', receivedAt: null });
    async function expectRead(query, fields) {
      const response = await read(query);
      assert.equal(response.status, 200, query);
      const { asOf } = response.body;
      assert.equal(asOf, new Date(asOf).toISOString(), query);
      assert.deepEqual(response.body, {
        scopeRevision: scope, asOf, revision: rollout.revision, counts, total: 21, offset: 0, ...fields,
      }, query);
    }

    // The target sorts after the 20 rows on the first page.
    const page = firstPage.map(row);
    await expectRead('', { items: page });
    await expectRead('?status=unreported', { status: 'unreported', matched: 21, items: page });
    await expectRead(query, { device: target, matched: 1, items: [row(target)] });
    await expectRead('?device=A', { device: 'A', matched: 1, items: [row('A')] });
    for (const device of ['missing', target.toLowerCase(), target.slice(0, -1)]) {
      await expectRead('?device=' + device, { device, matched: 0, items: [] });
    }
    assert.deepEqual(audits(), [20, 20, 1, 1, 0, 0, 0].map(count => [rollout.revision, 0, count]));
  } finally {
    db.close();
  }
});
