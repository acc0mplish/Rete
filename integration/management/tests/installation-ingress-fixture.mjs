import { execFileSync } from 'node:child_process';
import { randomUUID, X509Certificate } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { Agent, request } from 'node:https';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createRegistry } from '../registry.mjs';
import { createInstallationLifecycle } from '../registry/installation-lifecycle.mjs';
import { startServer } from '../server.mjs';
import { admin as fixtureAdmin, device } from './relay-alerts-fixture.mjs';

const organization = { id: 'org', label: 'Organization' };
const issuer = 'https://localhost';
const admin = { ...fixtureAdmin, issuer };
const scope = { organizationId: organization.id, allowedSites: new Set(['a']) };

async function reservePorts() {
  const sockets = [createServer(), createServer()];
  try {
    for (const socket of sockets) await once(socket.listen(0, '127.0.0.1'), 'listening');
    return sockets.map(socket => socket.address().port);
  } finally {
    await Promise.all(sockets.map(socket => new Promise(resolve => socket.close(resolve))));
  }
}

async function certificates(dir) {
  const openssl = (...args) => execFileSync('openssl', args, { cwd: dir, stdio: 'ignore', timeout: 15_000 });
  openssl('req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2',
    '-subj', '/CN=Synthetic ingress CA', '-addext', 'basicConstraints=critical,CA:TRUE',
    '-keyout', 'ca.key', '-out', 'ca.pem');
  await Promise.all([
    writeFile(join(dir, 'index.html'), ''),
    writeFile(join(dir, 'server.ext'), 'subjectAltName=DNS:console.localhost,IP:127.0.0.1\nextendedKeyUsage=serverAuth\n'),
    writeFile(join(dir, 'device.ext'), 'extendedKeyUsage=clientAuth\n'),
  ]);
  const tls = {};
  for (const name of ['server', 'original', 'unrelated', 'replacement']) {
    openssl('req', '-newkey', 'rsa:2048', '-nodes', '-subj', `/CN=${name}`,
      '-keyout', `${name}.key`, '-out', `${name}.csr`);
    openssl('x509', '-req', '-CA', 'ca.pem', '-CAkey', 'ca.key', '-CAcreateserial', '-days', '2',
      '-in', `${name}.csr`, '-out', `${name}.pem`, '-extfile', name === 'server' ? 'server.ext' : 'device.ext');
    if (name !== 'server') {
      tls[name] = {
        cert: await readFile(join(dir, `${name}.pem`)),
        key: await readFile(join(dir, `${name}.key`)),
      };
    }
  }
  return tls;
}

export async function installationIngress(t) {
  const dir = await mkdtemp(join(tmpdir(), 'rete-installation-ingress-'));
  const db = join(dir, 'fleet.sqlite');
  const agents = new Map();
  let server;
  let registry;
  let browserPort;
  let reportPort;

  async function stop() {
    for (const agent of agents.values()) agent.destroy();
    agents.clear();
    await server?.close();
    server = undefined;
  }

  t.after(async () => {
    try {
      await stop();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  const credentials = await certificates(dir);
  const caPath = join(dir, 'ca.pem');
  const ca = await readFile(caPath);
  const fingerprint = name => new X509Certificate(credentials[name].cert).fingerprint256.replaceAll(':', '').toLowerCase();
  const original = { ...device(1), fingerprint: fingerprint('original') };
  const unrelated = { ...device(2), fingerprint: fingerprint('unrelated') };
  const replacement = { ...original, generation: 2, fingerprint: fingerprint('replacement') };

  async function start(primary = [original]) {
    await stop();
    [browserPort, reportPort] = await reservePorts();
    server = await startServer({
      origin: `https://console.localhost:${browserPort}`, reportPort,
      tls: { cert: join(dir, 'server.pem'), key: join(dir, 'server.key'), deviceCa: caPath },
      oidc: { issuer, ca: caPath, clientId: 'console', clientSecret: 'fixture' },
      organization, sites: [{ id: 'a', label: 'Site' }], members: [admin],
      devices: [...primary, unrelated], db, ui: dir,
    }, {
      syntheticDeviceAudits: true,
      createAuth: () => ({ member: () => admin }),
      createRegistry: config => (registry = createRegistry(config)),
    });
    for (const [name, keys] of Object.entries(credentials)) {
      agents.set(name, new Agent({ keepAlive: true, maxSockets: 1, ca, ...keys }));
    }
  }

  function inspect(run) {
    const connection = new DatabaseSync(db);
    try {
      return run(connection);
    } finally {
      connection.close();
    }
  }

  function lifecycle(pc, action, kind = 'operator-attestation') {
    return inspect(connection => {
      const journal = createInstallationLifecycle(connection, organization.id);
      const target = { assetId: pc.id, deviceId: pc.id, siteId: pc.site, generation: pc.generation };
      const current = journal.read(scope, target);
      if (!action) return current;
      return journal.record(scope, target, {
        action, enrollmentSequence: current.enrollment.sequence, expectedRevision: current.revision,
        operationId: randomUUID(), proof: { kind, reference: randomUUID() },
      });
    });
  }

  function exchange(path, { certificate, body, headers = {} } = {}) {
    const port = certificate ? reportPort : browserPort;
    const payload = body === undefined ? undefined : JSON.stringify(body);
    return new Promise((resolve, reject) => {
      const req = request({
        hostname: '127.0.0.1', port, ca, agent: certificate ? agents.get(certificate) : false,
        path: `/api/management/${path}`, method: payload === undefined ? 'GET' : 'POST',
        headers: {
          Host: `${certificate ? '127.0.0.1' : 'console.localhost'}:${port}`,
          ...(payload === undefined ? {} : {
            'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload),
          }),
          ...headers,
        },
        signal: AbortSignal.timeout(5_000),
      }, async res => {
        try {
          const socket = res.socket;
          const chunks = await Array.fromAsync(res);
          resolve({ response: [res.statusCode, JSON.parse(Buffer.concat(chunks))], socket });
        } catch (error) {
          reject(error);
        }
      });
      req.on('error', reject);
      req.end(payload);
    });
  }

  function watch(pc) {
    const { revision } = registry.reportWatch(admin, pc.id);
    return registry.reportWatch(admin, pc.id, { action: 'start', operationId: randomUUID(), revision }).watch;
  }

  return { start, inspect, lifecycle, exchange, watch, original, unrelated, replacement };
}
