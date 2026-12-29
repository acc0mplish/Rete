import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { setDefaultResultOrder } from 'node:dns';
import { once } from 'node:events';
import { X509Certificate } from 'node:crypto';
import { lstat, readFile, realpath } from 'node:fs/promises';
import { request } from 'node:https';
import { createServer } from 'node:net';
import { basename, dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { startServer } from '../../server.mjs';
import { readConfig } from '../../server/config.mjs';
import { provisionAuditGroup, seedDeviceAudit } from './device_audit_input.mjs';

const origin = 'https://console.localhost:9443';
const issuer = 'https://localhost:9445';

async function requireAbsent(path) {
  const info = await lstat(path).catch(error => {
    if (error.code !== 'ENOENT') throw error;
  });
  assert(info === undefined);
}

async function privateFile(directory, name) {
  const path = join(directory, name);
  const info = await lstat(path);
  assert(info.isFile() && info.uid === process.getuid() && (info.mode & 0o077) === 0);
  return path;
}

async function loadFixture(path, scratch) {
  const directory = dirname(path);
  assert.equal(basename(path), 'server.json');
  assert.equal(await realpath(directory), directory);
  const info = await lstat(directory);
  assert(info.isDirectory() && info.uid === process.getuid() && (info.mode & 0o077) === 0);
  for (let parent = directory; ; parent = dirname(parent)) {
    await requireAbsent(join(parent, '.git'));
    if (parent === dirname(parent)) break;
  }
  for (const name of ['fleet.sqlite', 'fleet.sqlite-wal', 'fleet.sqlite-shm', 'seq.json']) {
    await requireAbsent(join(directory, name));
  }
  const config = await readConfig(await privateFile(directory, 'server.json'));
  const providerPath = await privateFile(directory, 'provider.json');
  const provider = JSON.parse(await readFile(providerPath, 'utf8'));
  const cert = await privateFile(directory, 'server.pem');
  const key = await privateFile(directory, 'server.key');
  const ca = await privateFile(directory, 'ca.pem');
  const providerCert = await privateFile(directory, 'provider.pem');
  const providerKey = await privateFile(directory, 'provider.key');
  const pcCert = await privateFile(directory, 'pc1.pem');
  await privateFile(directory, 'pc1.key');
  const ui = join(directory, 'ui');
  assert.equal(await realpath(ui), ui);
  const { organization, sites, members, devices } = config;
  assert(config.origin === origin && config.reportPort === 9444 && config.ui === ui &&
    config.db === join(directory, 'fleet.sqlite') && organization.id === 'a' &&
    config.tls.cert === cert && config.tls.key === key && config.tls.deviceCa === ca &&
    config.oidc.ca === ca && config.oidc.issuer === issuer && provider.issuer === issuer &&
    config.oidc.clientId === 'test-console' && provider.clientId === 'test-console' &&
    config.oidc.clientSecret === provider.clientSecret && provider.cert === providerCert &&
    provider.key === providerKey && provider.redirectUri === origin + '/auth/callback' &&
    provider.enableScaleSubjects === undefined && provider.testAdminMfa === undefined);
  assert.deepEqual(members.map(({ id, issuer, subject, role, sites }) => [id, issuer, subject, role, sites]),
    [['m1', issuer, 'u1', 'admin', ['s1', 's2']], ['m2', issuer, 'u2', 'viewer', ['s1']]]);
  assert.deepEqual(devices.map(({ id, name, site, generation }) => [id, name, site, generation]),
    [['pc1', 'Office-One', 's1', 1], ['pc2', 'Office-Two', 's2', 1]]);
  const fingerprint = new X509Certificate(await readFile(pcCert)).fingerprint256.replaceAll(':', '').toLowerCase();
  assert(devices[0].fingerprint === fingerprint);
  assert(scratch !== directory && await realpath(scratch) === scratch);
  const scratchInfo = await lstat(scratch);
  assert(scratchInfo.isDirectory() && scratchInfo.uid === process.getuid() && (scratchInfo.mode & 0o077) === 0);
  const db = join(scratch, 'fleet.sqlite');
  for (const suffix of ['', '-wal', '-shm', '-journal']) await requireAbsent(db + suffix);
  return {
    directory, providerPath, providerCert, ca,
    config: {
      origin, reportPort: 9444, ui, db, organization, sites, members, devices,
      tls: { cert, key, deviceCa: ca },
      oidc: { issuer, ca, clientId: 'test-console', clientSecret: config.oidc.clientSecret },
    },
  };
}

async function checkPorts() {
  const listeners = [9443, 9444, 9445].map(() => createServer());
  try {
    const bound = await Promise.allSettled(listeners.map((server, index) =>
      once(server.listen(9443 + index, '127.0.0.1'), 'listening')));
    assert(bound.every(result => result.status === 'fulfilled'), 'Fixture port in use');
  } finally {
    await Promise.all(listeners.map(server => new Promise(resolve => server.close(resolve))));
  }
}

async function waitForProvider(child, closed, ca, expectedCert) {
  for (let attempt = 0; attempt < 40; attempt++) {
    const ready = await Promise.race([closed.then(() => false), new Promise(resolve => {
      const req = request({
        hostname: '127.0.0.1', servername: 'localhost', port: 9445, ca, agent: false,
        path: '/.well-known/openid-configuration', headers: { Host: 'localhost:9445' },
      }, res => {
        const matches = res.socket.getPeerCertificate().raw?.equals(expectedCert);
        res.resume();
        res.on('end', () => resolve(res.statusCode === 200 && matches));
        res.on('error', () => resolve(false));
      });
      req.on('error', () => resolve(false));
      req.setTimeout(500, () => req.destroy());
      req.end();
    })]);
    if (child.exitCode !== null || child.signalCode !== null) break;
    if (ready) return;
    await delay(100);
  }
  throw new Error('Temporary provider unavailable');
}

let provider;
let closed;
let server;
let stage = 'fixture validation';
try {
  assert.equal(process.argv.length, 4);
  const fixture = await loadFixture(process.argv[2], process.argv[3]);
  stage = 'port availability';
  await checkPorts();
  stage = 'synthetic group provisioning';
  provisionAuditGroup(fixture.config);
  stage = 'OIDC startup';
  provider = spawn(process.execPath, [
    fileURLToPath(new URL('../provider/provider.mjs', import.meta.url)), fixture.providerPath,
  ], { stdio: 'ignore' });
  closed = new Promise(resolve => {
    provider.once('error', resolve);
    provider.once('close', resolve);
  });
  await waitForProvider(provider, closed, await readFile(fixture.ca),
    new X509Certificate(await readFile(fixture.providerCert)).raw);
  stage = 'management startup';
  setDefaultResultOrder('ipv4first');
  server = await startServer(fixture.config, { syntheticDeviceAudits: true });
  stage = 'mTLS ingestion';
  const evidence = await seedDeviceAudit(fixture.directory);
  const finished = once(process.stdin, 'end');
  process.stdin.resume();
  console.log(JSON.stringify(evidence));
  await Promise.race([finished, closed.then(() => { throw new Error('Provider stopped'); })]);
} catch {
  console.error(`PRD-478 fixture failed during ${stage}`);
  process.exitCode = 1;
} finally {
  try {
    await server?.close();
  } finally {
    provider?.kill();
    await closed;
    process.stdin.destroy();
  }
}
