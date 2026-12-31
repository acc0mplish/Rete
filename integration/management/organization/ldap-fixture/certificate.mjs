import { spawn } from 'node:child_process';
import { lstatSync, realpathSync } from 'node:fs';
import { lstat, unlink, writeFile } from 'node:fs/promises';
import { assertLdapLab } from './guard.mjs';

const binaries = Object.freeze({
  openssl: '/usr/bin/openssl',
  slapadd: '/usr/sbin/slapadd',
  slapd: '/usr/sbin/slapd',
});

export function spawnFixtureProcess(name, args, root) {
  assertLdapLab();
  if (!Object.hasOwn(binaries, name)) throw new Error('Invalid LDAP fixture executable');
  const path = binaries[name];
  const resolved = realpathSync(path);
  if (resolved !== path && !(name === 'slapadd' && resolved === binaries.slapd)) {
    throw new Error('Invalid LDAP fixture executable');
  }
  const executable = lstatSync(resolved);
  if (!executable?.isFile() || executable.uid !== 0 || (executable.mode & 0o7022) !== 0) {
    throw new Error('Invalid LDAP fixture executable');
  }
  const child = spawn(path, args, {
    cwd: root,
    env: { HOME: root, TMPDIR: root, LC_ALL: 'C' },
    shell: false,
    stdio: 'ignore',
  });
  let exited = false;
  child.on('error', () => {});
  child.once('exit', () => { exited = true; });
  const closed = new Promise((resolve) => {
    child.once('close', (code) => resolve(code));
  });
  return {
    pid: child.pid,
    closed,
    running: () => !exited && child.pid !== undefined,
    kill: (signal) => child.kill(signal),
  };
}

export async function runFixtureProcess(name, args, root) {
  const process = spawnFixtureProcess(name, args, root);
  let expired = false;
  const timer = setTimeout(() => {
    expired = true;
    process.kill('SIGKILL');
  }, 5000);
  try {
    if (await process.closed !== 0 || expired) throw new Error('LDAP fixture helper failed');
  } finally {
    clearTimeout(timer);
  }
}

async function issue(root, cert, key) {
  for (const file of [cert, key]) {
    await writeFile(file, '', { flag: 'wx', mode: 0o600 });
  }
  await runFixtureProcess('openssl', [
    'req', '-config', '/dev/null', '-x509', '-newkey', 'rsa:2048', '-noenc',
    '-keyout', key, '-out', cert, '-subj', '/CN=127.0.0.1', '-days', '1',
    '-addext', 'subjectAltName=IP:127.0.0.1',
    '-addext', 'extendedKeyUsage=serverAuth',
    '-addext', 'basicConstraints=critical,CA:TRUE',
  ], root);
  for (const file of [cert, key]) {
    const info = await lstat(file);
    if (!info.isFile() || info.uid !== 1000 || (info.mode & 0o7777) !== 0o600 || info.nlink !== 1) {
      throw new Error('Invalid LDAP fixture certificate file');
    }
  }
}

export async function issueFixtureCertificates(root) {
  assertLdapLab();
  const caFile = root + '/cert.pem';
  const wrongCaFile = root + '/wrong.pem';
  const keyFile = root + '/key.pem';
  const wrongKey = root + '/wrong.key';
  await issue(root, caFile, keyFile);
  await issue(root, wrongCaFile, wrongKey);
  await unlink(wrongKey);
  return { caFile, wrongCaFile, keyFile };
}
