import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { request } from 'node:https';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRegistry } from './registry.mjs';
import { startServer } from './server.mjs';
import { admin, device, viewer } from './tests/relay-alerts-fixture.mjs';

export const pc = device(1);
export const otherPc = device(2);
export const rival = { ...admin, id: 'other-admin', subject: 'other-admin' };
export const auditConfig = {
  organization: { id: 'synthetic-audit', label: 'Synthetic audit' },
  sites: [{ id: 'a', label: 'Site A' }],
  devices: [pc, otherPc],
  members: [admin, viewer, rival],
};

export function assignGroup(registry, target, group) {
  const { editVersion } = registry.detail(admin, target.id).device;
  registry.assign(admin, { targets: [{ id: target.id, editVersion }], changes: { group } });
}

async function availablePorts() {
  const sockets = [createServer(), createServer()];
  try {
    await Promise.all(sockets.map(socket => once(socket.listen(0, '127.0.0.1'), 'listening')));
    return sockets.map(socket => socket.address().port);
  } finally {
    await Promise.all(sockets.map(socket => new Promise(resolve => socket.close(resolve))));
  }
}

export async function auditHttpFixture(t, enabled) {
  const dir = await mkdtemp(join(tmpdir(), 'rete-audit-http-'));
  let server;
  t.after(async () => {
    try {
      await server?.close();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
  const cert = join(dir, 'server.pem');
  const key = join(dir, 'server.key');
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
    '-subj', '/CN=console.localhost', '-addext', 'basicConstraints=critical,CA:TRUE',
    '-addext', 'subjectAltName=DNS:console.localhost,IP:127.0.0.1', '-keyout', key, '-out', cert],
  { cwd: dir, stdio: 'ignore' });
  await writeFile(join(dir, 'index.html'), '');
  const ca = await readFile(cert);
  const [port, reportPort] = await availablePorts();
  const host = `console.localhost:${port}`;
  const origin = `https://${host}`;
  const issuer = 'https://localhost';
  const members = auditConfig.members.map(member => ({ ...member, issuer }));
  const logins = new Map(members.map(member => [member.id, randomBytes(16).toString('hex')]));
  let onRevision;
  let registry;
  server = await startServer({
    ...auditConfig, members, origin, reportPort, tls: { cert, key, deviceCa: cert },
    ui: dir, db: join(dir, 'fleet.sqlite'), syntheticDeviceAudits: true,
    oidc: { issuer, ca: cert, clientId: 'console', clientSecret: 'fixture' },
  }, {
    syntheticDeviceAudits: enabled,
    createRegistry: config => (registry = createRegistry(config)),
    createAuth: () => {
      const member = req => members.find(candidate => req.headers.cookie === 'session=' + candidate.id);
      return {
        member,
        sessionRevision(req) {
          const revision = logins.get(member(req)?.id);
          onRevision?.();
          return revision;
        },
      };
    },
  });
  if (enabled === true) {
    const operator = members[0];
    const { editVersion } = registry.detail(operator, pc.id).device;
    registry.assign(operator, { targets: [{ id: pc.id, editVersion }], changes: { group: 'Synthetic group' } });
  }

  function send(path, { account = admin.id, method = 'POST', body, fields = {}, omit = [] } = {}) {
    const payload = typeof body === 'string' ? body : body === undefined ? '' : JSON.stringify(body);
    const member = members.find(candidate => candidate.id === account);
    const headers = {
      Host: host,
      Origin: origin,
      'Content-Type': 'application/json',
      'Content-Length': String(Buffer.byteLength(payload)),
      ...(member && {
        Cookie: 'session=' + member.id,
        'X-Rete-Scope-Revision': registry.me(member).scopeRevision,
      }),
      ...fields,
    };
    for (const name of omit) delete headers[name];
    return new Promise((resolve, reject) => {
      const req = request({
        hostname: '127.0.0.1', port, ca, agent: false, path, method,
        headers: Object.entries(headers).flatMap(([name, values]) => [values].flat().flatMap(value => [name, value])),
      }, async res => {
        try {
          const bytes = Buffer.concat(await Array.fromAsync(res));
          resolve({ status: res.statusCode, body: JSON.parse(bytes.toString()), cache: res.headers['cache-control'] });
        } catch (error) {
          reject(error);
        }
      });
      req.on('error', reject);
      req.end(payload);
    });
  }
  return {
    registry, send, origin,
    rotate(account = admin.id) { logins.set(account, randomBytes(16).toString('hex')); },
    set onRevision(callback) { onRevision = callback; },
  };
}
