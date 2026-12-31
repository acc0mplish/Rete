import { X509Certificate } from 'node:crypto';
import { lstat, mkdir, mkdtemp, readFile, readdir, readlink, rm, writeFile } from 'node:fs/promises';
import { connect } from 'node:tls';
import { setTimeout as delay } from 'node:timers/promises';
import { issueFixtureCertificates, runFixtureProcess, spawnFixtureProcess } from './certificate.mjs';
import { assertLdapLab } from './guard.mjs';
import { fixtureSource } from './source.mjs';

const host = '127.0.0.1';
const port = 1636;
const endpoint = 'ldaps://127.0.0.1:1636';

function serverConfig(state, caFile, keyFile) {
  return `include /etc/ldap/schema/core.schema
include /etc/ldap/schema/cosine.schema
include /etc/ldap/schema/inetorgperson.schema
pidfile ${state}/slapd.pid
argsfile ${state}/slapd.args
TLSCertificateFile ${caFile}
TLSCertificateKeyFile ${keyFile}
modulepath /usr/lib/ldap
moduleload back_mdb
database mdb
maxsize 8388608
suffix "dc=rete,dc=test"
directory ${state}/data
access to * by * read
`;
}

async function assertPrivate(path, type, mode) {
  const info = await lstat(path);
  const matches = type === 'directory' ? info.isDirectory() : info.isFile() && info.nlink === 1;
  if (!matches || info.uid !== 1000 || (info.mode & 0o7777) !== mode) {
    throw new Error('Invalid LDAP fixture state');
  }
}

async function ownsListener(child) {
  if (!child.running()) return false;
  const tcp = await readFile('/proc/net/tcp', 'ascii');
  const localAddress = '0100007F:0664';
  const listeners = tcp.trim().split('\n').slice(1)
    .map((line) => line.trim().split(/\s+/))
    .filter((fields) => fields[1] === localAddress && fields[3] === '0A');
  if (listeners.length !== 1) return false;
  const socket = 'socket:[' + listeners[0][9] + ']';
  const descriptors = '/proc/' + child.pid + '/fd';
  for (const fd of await readdir(descriptors)) {
    const target = await readlink(descriptors + '/' + fd).catch(() => null);
    if (target === socket) return child.running();
  }
  return false;
}

function probeTls(ca, expected, timeout) {
  return new Promise((resolve) => {
    const socket = connect({ host, port, ca, rejectUnauthorized: true });
    const timer = setTimeout(() => finish(false), timeout);
    function finish(ready) {
      clearTimeout(timer);
      socket.destroy();
      resolve(ready);
    }
    socket.once('error', () => finish(false));
    socket.once('close', () => finish(false));
    socket.once('secureConnect', () => {
      const peer = socket.getPeerCertificate().raw;
      finish(socket.authorized && Buffer.isBuffer(peer) && peer.equals(expected));
    });
  });
}

async function waitUntilReady(child, ca) {
  const expected = new X509Certificate(ca).raw;
  const deadline = performance.now() + 5000;
  while (child.running() && performance.now() < deadline) {
    if (await ownsListener(child).catch(() => false)) {
      const remaining = deadline - performance.now();
      if (remaining > 0 && await probeTls(ca, expected, Math.min(remaining, 200))
          && child.running() && await ownsListener(child).catch(() => false)
          && performance.now() < deadline) return;
    }
    await delay(25);
  }
  throw new Error('LDAP fixture did not become ready');
}

async function reapWithin(child, milliseconds) {
  let timer;
  try {
    return await Promise.race([
      child.closed.then(() => true),
      new Promise((resolve) => { timer = setTimeout(() => resolve(false), milliseconds); }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

export async function createLdapGuest(t) {
  let root;
  try {
    assertLdapLab();
    root = await mkdtemp('/tmp/rete-ldap-');
    await assertPrivate(root, 'directory', 0o700);
    const { caFile, wrongCaFile, keyFile } = await issueFixtureCertificates(root);
    const ca = await readFile(caFile);
    const state = root + '/state';
    const config = state + '/server.conf';
    const source = state + '/source.ldif';
    let daemon;
    let pending = Promise.resolve();
    let disposing = false;

    function enqueue(action) {
      const next = pending.then(action).catch(() => {
        throw new Error('LDAP fixture lifecycle failed');
      });
      pending = next.catch(() => {});
      return next;
    }

    async function clearPhase() {
      if (daemon) {
        daemon.kill('SIGTERM');
        if (!await reapWithin(daemon, 750)) {
          daemon.kill('SIGKILL');
          if (!await reapWithin(daemon, 750)) throw new Error('LDAP fixture did not stop');
        }
        daemon = undefined;
      }
      await rm(state, { recursive: true, force: true });
    }

    t.after(() => {
      disposing = true;
      return enqueue(async () => {
        await clearPhase();
        await rm(root, { recursive: true, force: true });
      });
    });

    return Object.freeze({
      caFile,
      wrongCaFile,
      replace: async (phase) => {
        const ldif = fixtureSource(phase);
        if (disposing) throw new Error('LDAP fixture is closed');
        return enqueue(async () => {
          assertLdapLab();
          await clearPhase();
          try {
            await assertPrivate(root, 'directory', 0o700);
            await assertPrivate(caFile, 'file', 0o600);
            await assertPrivate(keyFile, 'file', 0o600);
            if (!(await readFile(caFile)).equals(ca)) throw new Error('LDAP fixture certificate changed');
            await mkdir(state, { mode: 0o700 });
            await mkdir(state + '/data', { mode: 0o700 });
            await assertPrivate(state, 'directory', 0o700);
            await assertPrivate(state + '/data', 'directory', 0o700);
            await writeFile(config, serverConfig(state, caFile, keyFile), { flag: 'wx', mode: 0o400 });
            await writeFile(source, ldif, { flag: 'wx', mode: 0o400 });
            await assertPrivate(config, 'file', 0o400);
            await assertPrivate(source, 'file', 0o400);
            await runFixtureProcess('slapadd', ['-f', config, '-l', source], root);
            daemon = spawnFixtureProcess('slapd', ['-f', config, '-h', endpoint, '-d', '0'], root);
            await waitUntilReady(daemon, ca);
          } catch {
            await clearPhase();
            throw new Error('LDAP fixture phase failed');
          }
        });
      },
      stop: async () => {
        if (disposing) return pending;
        return enqueue(clearPhase);
      },
    });
  } catch {
    if (root) await rm(root, { recursive: true, force: true }).catch(() => {});
    throw new Error('LDAP fixture setup failed');
  }
}
