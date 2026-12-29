import assert from 'node:assert/strict';
import { randomUUID, X509Certificate } from 'node:crypto';
import { chmod, mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { rootCertificates } from 'node:tls';
import { runReporter } from '../report.mjs';

const versionFile = new URL('../../../client/package.json', import.meta.url);
const platforms = { linux: 'linux', darwin: 'macos', win32: 'windows' };

export async function relayFixture(t) {
  const directory = await mkdtemp(join(await realpath(tmpdir()), 'rete-relay-reporter-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const ancestor = join(directory, 'relay');
  await mkdir(ancestor, { mode: 0o700 });
  const parent = join(ancestor, 'samples');
  await mkdir(parent, { mode: 0o700 });
  await chmod(parent, 0o700);
  const path = join(parent, 'relay-status.json');
  const pool = 20;
  const cert = join(directory, 'cert.pem');
  const pem = rootCertificates[0];
  await writeFile(cert, pem, { mode: 0o600 });
  const fingerprint = new X509Certificate(pem).fingerprint256.replaceAll(':', '').toLowerCase();
  const config = {
    endpoint: 'https://127.0.0.1:9444/api/management/reports',
    ca: cert, cert, key: cert, state: join(directory, 'state.json'),
    id: 'relay-pc1', generation: 3,
  };
  const configured = { ...config, relaySnapshot: { path, pool } };
  const { version } = JSON.parse(await readFile(versionFile, 'utf8'));
  const binding = { id: config.id, generation: config.generation, fingerprint };
  const baseline = { id: config.id, generation: config.generation, os: platforms[process.platform], version };
  const sample = (overrides) => ({
    schemaVersion: 1, ...binding, pool, status: 'failed', sampledAt: Date.now(), ...overrides,
  });
  const write = async (bytes) => {
    const temp = join(parent, randomUUID());
    await writeFile(temp, bytes, { flag: 'wx', mode: 0o600 });
    await chmod(temp, 0o600);
    await rename(temp, path);
  };
  const publish = (overrides) => write(JSON.stringify(sample(overrides)));
  const report = async (sequence, observation, options = {}, settings = configured, extra = {}) => {
    let calls = 0;
    const result = await runReporter(settings, {
      once: true, init: sequence === 1, onError: assert.fail, ...options,
      send: async (url, _tls, body) => {
        calls++;
        assert.equal(url.href, config.endpoint);
        assert.deepEqual(body, {
          ...baseline, sequence, ...extra,
          ...(observation === undefined ? {} : { relayObservation: observation }),
        });
      },
    });
    assert.equal(calls, 1);
    assert.deepEqual(JSON.parse(await readFile(config.state, 'utf8')), { ...binding, sequence });
    return result;
  };
  return { directory, ancestor, parent, path, pool, config, configured, version, sample, write, publish, report };
}
