import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { request } from 'node:https';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createRegistry } from './registry.mjs';
import { digest, policyApply, policySource } from './registry/policy-review.mjs';
import { startServer } from './server.mjs';

const api = '/api/management';
const endpoint = api + '/clients/pc1';
const revision = '1'.repeat(32);
const device = { id: 'pc1', name: 'Fixture', site: 's1', generation: 1, fingerprint: 'a'.repeat(64) };

async function availablePorts() {
  const sockets = [createServer(), createServer()];
  try {
    await Promise.all(sockets.map(socket => once(socket.listen(0, '127.0.0.1'), 'listening')));
    return sockets.map(socket => socket.address().port);
  } finally {
    await Promise.all(sockets.map(socket => new Promise(resolve => socket.close(resolve))));
  }
}

async function fixture(t, enableFreshness) {
  const dir = await mkdtemp(join(tmpdir(), 'rete-policy-detail-'));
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
    '-subj', '/CN=Policy freshness test CA', '-addext', 'basicConstraints=critical,CA:TRUE',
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
  const now = Date.now();
  const manifest = {
    organizationId: 'org', source: policySource, apply: policyApply, version: 7,
    notBefore: now - 400_000_000, expiresAt: now - 300_000_000,
    requester: 'a'.repeat(64), draft: { module: 'terminal' },
    targets: [{ id: 'pc1', generation: 1, siteId: 's1', groupId: null, proposed: 'allow' }],
  };
  const key = digest(manifest);
  const snapshot = { manifest, digest: key, audit: {
    at: manifest.notBefore, version: 7, digest: key, requester: manifest.requester, reviewer: 'b'.repeat(64),
  } };
  let registry;
  let verified;
  let reads = 0;
  const hooks = {};
  server = await startServer({
    origin: 'https://' + host, reportPort, ui: dir, db: join(dir, 'fleet.sqlite'),
    tls: { cert: join(dir, 'server.pem'), key: join(dir, 'server.key'), deviceCa: join(dir, 'ca.pem') },
    organization: { id: 'org', label: 'Organization' },
    oidc: { issuer, ca: join(dir, 'ca.pem'), clientId: 'console', clientSecret: 'fixture' },
    sites: [{ id: 's1', label: 'North' }], members, devices: [device],
  }, {
    createAuth: () => ({
      member: req => members.find(member => req.headers.cookie === 'session=' + member.id),
      sessionRevision: () => hooks.replaced ? "2".repeat(32) : revision,
    }),
    createRegistry: (...args) => (registry = createRegistry(...args)),
    ...(enableFreshness && { policyFreshness: {
      readIssued: () => { reads++; hooks.issue?.(); return snapshot; },
      readVerifiedReport: () => { hooks.report?.(); return verified; },
    } }),
  });
  function report(sequence) {
    assert.deepEqual(registry.report(device.fingerprint, {
      id: device.id, generation: 1, sequence, os: 'linux', version: '1.0.0',
      policyObservation: { terminal: { version: 7, local: 'allow', effective: 'allow' } },
    }), { accepted: true });
    const { scopeRevision, device: row } = registry.detail(members[0], device.id, true);
    return { scopeRevision, organizationId: 'org', deviceId: device.id, generation: 1,
      sequence, digest: key, version: 7, module: 'terminal', action: 'allow',
      receivedAt: row.lastReportAt, observedAt: Date.parse(row.lastReportAt), revocationSyncedAt: null };
  }

  function browser(path, { role = 'admin', scope, headers = {} } = {}) {
    return new Promise((resolve, reject) => {
      const req = request({ hostname: '127.0.0.1', port, path, ca, agent: false, headers: {
        ...headers, Host: host, Cookie: 'session=' + role,
        ...(scope !== undefined && { 'X-Rete-Scope-Revision': scope }),
      } }, async res => {
        try {
          assert.equal(res.headers['content-type'], 'application/json');
          const bytes = Buffer.concat(await Array.fromAsync(res));
          resolve({ status: res.statusCode, body: JSON.parse(bytes.toString()),
            revision: res.headers['x-rete-session-revision'] });
        } catch (error) {
          reject(error);
        }
      });
      req.on('error', reject);
      req.end();
    });
  }
  return { browser, report, hooks, verify: value => { verified = value; }, reads: () => reads };
}

const observation = { 'X-Rete-Policy-Observation': '1', 'X-Rete-Policy-History': '1',
  'X-Rete-Desktop-History': '1', 'X-Rete-Preflight-History': '1', 'X-Rete-First-Receipt': '1' };

test('authenticated HTTPS detail attaches freshness beside the existing evidence and histories', async t => {
  const f = await fixture(t, true);
  const scope = (await f.browser(api + '/me')).body.scopeRevision;
  const viewerScope = (await f.browser(api + '/me', { role: 'viewer' })).body.scopeRevision;
  const read = () => f.browser(endpoint, { scope, headers: observation });
  const first = f.report(1);

  assert.equal((await f.browser(endpoint, { scope })).body.policyFreshness, undefined);
  assert.equal((await f.browser(endpoint, { scope: viewerScope, headers: observation })).status, 403);
  assert.equal((await f.browser(endpoint, { role: 'viewer', scope: viewerScope,
    headers: { 'X-Rete-Policy-Observation': '1' } })).status, 403);
  assert.equal((await f.browser(endpoint, { role: 'absent', scope, headers: observation })).status, 401);
  assert.equal((await f.browser(endpoint + '-missing', { scope, headers: observation })).status, 404);
  assert.equal(f.reads(), 0);

  const forged = await f.browser(endpoint + '?sequence=1&action=allow', { scope, headers: {
    ...observation, 'X-Rete-Policy-Freshness': JSON.stringify(first), 'X-Rete-Session-Revision': 'f'.repeat(32),
  } });
  assert.equal(forged.status, 200);
  assert.equal(forged.revision, revision);
  assert.equal(forged.body.policyFreshness.applied, null);

  f.verify(first);
  const verified = await read();
  assert.equal(verified.status, 200);
  assert.equal(verified.body.scopeRevision, scope);
  assert.equal(verified.body.policyFreshness.reportSequence, 1);
  assert.equal(verified.body.policyFreshness.applied.receivedAt, first.receivedAt);
  assert.equal(verified.body.policyFreshness.risk, 'policy_denied');
  assert.equal(verified.body.device.policyEvidence.terminal.version, 7);
  assert.equal(verified.body.device.policyHistory[0].sequence, 1);
  assert.equal(verified.body.device.desktopHistory[0].sequence, 1);
  assert.equal(verified.body.device.preflightHistory[0].sequence, 1);
  assert.equal(verified.body.device.firstReceipt.sequence, 1);
  assert.deepEqual(verified.body.device.recentReports, forged.body.device.recentReports);

  const second = f.report(2);
  const stale = await read();
  assert.equal(stale.body.policyFreshness.reportSequence, 2);
  assert.equal(stale.body.policyFreshness.applied, null);
  f.verify(second);
  assert.equal((await read()).body.policyFreshness.applied.receivedAt, second.receivedAt);
});

test('HTTPS detail stays compatible without an injected source', async t => {
  const f = await fixture(t, false);
  const { scopeRevision: scope } = f.report(1);
  const detail = await f.browser(endpoint, { scope, headers: observation });
  assert.equal(detail.status, 200);
  assert.deepEqual(Object.keys(detail.body), ['scopeRevision', 'device']);
  assert.equal(detail.body.device.policyHistory[0].sequence, 1);
  assert.equal(f.reads(), 0);
});

test('in-call registry replacement or logout cannot publish a stale sidecar', async t => {
  const f = await fixture(t, true);
  let sequence = 1;
  const first = f.report(sequence);
  const read = () => f.browser(endpoint, { scope: first.scopeRevision, headers: observation });
  f.verify(first);
  for (const key of ['issue', 'report']) {
    f.hooks[key] = () => {
      delete f.hooks[key];
      f.verify(f.report(++sequence));
    };
    const { body } = await read();
    assert.equal(body.policyFreshness, undefined);
    assert.equal(body.device.recentReports[0].sequence, sequence);
  }
  f.hooks.report = () => { f.hooks.replaced = true; };
  const denied = await read();
  assert.equal(denied.status, 403);
  assert.equal(denied.body.device, undefined);
});
