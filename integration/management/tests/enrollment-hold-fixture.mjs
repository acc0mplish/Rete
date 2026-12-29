import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { request } from 'node:https';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startServer } from '../server.mjs';

async function availablePorts() {
  const sockets = [createServer(), createServer()];
  try {
    await Promise.all(sockets.map(socket => once(socket.listen(0, '127.0.0.1'), 'listening')));
    return sockets.map(socket => socket.address().port);
  } finally {
    await Promise.all(sockets.map(socket => new Promise(resolve => socket.close(resolve))));
  }
}

export async function enrollmentHoldFixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'rete-enrollment-hold-'));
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
  const token = randomBytes(32).toString('hex');
  const authorization = `Bearer ${token}`;
  const issuer = 'https://localhost';
  let host;
  let port;
  let origin;
  const revisions = new Map(['admin', 'viewer'].map(role => [role, randomBytes(16).toString('hex')]));
  let onSessionCheck;

  function rotateSession(role = 'admin') {
    revisions.set(role, randomBytes(16).toString('hex'));
  }

  async function start(adminSubject = 'admin') {
    await server?.close();
    let reportPort;
    [port, reportPort] = await availablePorts();
    host = `console.localhost:${port}`;
    origin = `https://${host}`;
    const members = ['admin', 'viewer'].map(role => ({
      issuer, id: role, subject: role === 'admin' ? adminSubject : role, label: role, role, sites: ['site'],
    }));
    server = await startServer({
      origin, reportPort, tls: { cert, key, deviceCa: cert },
      ui: dir, db: join(dir, 'fleet.sqlite'),
      organization: { id: 'org', label: 'Organization' },
      oidc: { issuer, ca: cert, clientId: 'console', clientSecret: 'fixture' },
      sites: [{ id: 'site', label: 'Site' }], members, devices: [],
      serviceReaders: [{
        id: 'reader', organizationId: 'org', siteId: 'site', groupId: 'a'.repeat(64),
        permission: 'inventory:read', expiresAt: new Date(Date.now() + 3600000).toISOString(),
        tokenSha256: createHash('sha256').update(token).digest('hex'),
      }],
    }, {
      createAuth: () => {
        const member = req => members.find(member => req.headers.cookie === 'session=' + member.id);
        return {
          member,
          sessionRevision(req) {
            const revision = revisions.get(member(req)?.id);
            onSessionCheck?.(req);
            return revision;
          },
        };
      },
    });
  }

  function browser(path, {
    role = 'admin', scope, method = 'GET', body, headers = [],
    session = revisions.get(role), sendBody,
  } = {}) {
    const fields = ['Host', host];
    if (role !== null) fields.push('Cookie', 'session=' + role);
    for (const revision of [scope].flat()) {
      if (revision !== undefined) fields.push('X-Rete-Scope-Revision', revision);
    }
    if (method === 'POST') fields.push('Content-Type', 'application/json');
    if (method === 'POST' && path.split('?')[0] === '/api/management/enrollment-hold') {
      for (const revision of [session].flat()) {
        if (revision !== null && revision !== undefined) fields.push('X-Rete-Session-Revision', revision);
      }
    }
    if (body !== undefined) fields.push('Content-Length', String(Buffer.byteLength(body)));
    fields.push(...headers);
    return new Promise((resolve, reject) => {
      const req = request({ hostname: '127.0.0.1', port, ca, agent: false, path, method, headers: fields },
        async res => {
          try {
            assert.equal(res.headers['content-type'], 'application/json');
            const bytes = Buffer.concat(await Array.fromAsync(res));
            const response = { status: res.statusCode, body: JSON.parse(bytes.toString()) };
            if (path === '/api/management/me' && response.status === 200) {
              response.sessionRevision = res.headersDistinct['x-rete-session-revision'];
            }
            resolve(response);
          } catch (error) {
            reject(error);
          }
        });
      req.on('error', reject);
      if (sendBody) req.setTimeout(5000, () => req.destroy(new Error('fixture request timed out')));
      if (sendBody) sendBody(req);
      else req.end(body);
    });
  }

  await start();
  return {
    start, browser, authorization, rotateSession,
    set onSessionCheck(callback) { onSessionCheck = callback; },
    get origin() { return origin; },
  };
}
