import assert from 'node:assert/strict';
import fs, { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { runReporter } from './report.mjs';

const certificate = `-----BEGIN CERTIFICATE-----
MIIBOzCB7qADAgECAhRgYfONVWK/DifJOoL3hKHoeOX5DTAFBgMrZXAwJDEiMCAG
A1UEAwwZc3ludGhldGljLWRlc2t0b3AtcmVmcmVzaDAeFw0yNjEyMjgwMjA1MTNa
Fw0yNjEyMjkwMjA1MTNaMCQxIjAgBgNVBAMMGXN5bnRoZXRpYy1kZXNrdG9wLXJl
ZnJlc2gwKjAFBgMrZXADIQAxh8d5nIa8Jp5qJtIY26/mIYtmsJV2ytYf0smzuHIw
xKMyMDAwHQYDVR0OBBYEFOjtt6i0uUoRyceBurwdyug10zKaMA8GA1UdEwEB/wQF
MAMBAf8wBQYDK2VwA0EA+/xp5FcgXFAqRsZPNXGNa4Mdb2mqUF54NX4F4DcFYXjD
nYlWtNFDQnOfeWnnOjBuEG/AgJaMTcwU4ofbOlfDDg==
-----END CERTIFICATE-----
`;
const features = { profile: 'full', modules: { terminal: 'available' } };
const version = JSON.parse(await readFile(new URL('../../client/package.json', import.meta.url))).version;
const os = { darwin: 'macos', linux: 'linux', win32: 'windows' }[process.platform];
const unexpected = () => assert.fail('Unexpected reporter callback');

async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), 'rete-feature-watch-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const cert = join(directory, 'synthetic.pem');
  await writeFile(cert, certificate, { mode: 0o600 });
  const config = {
    endpoint: 'https://127.0.0.1:9444/api/management/reports',
    id: 'pc1', generation: 1, ca: cert, cert, key: cert,
    state: join(directory, 'state.json'),
    preflightProbe: { directory, requiredMiB: 1 },
  };
  const featureSnapshot = join(directory, 'feature-status.json');
  const snapshot = { schemaVersion: 1, id: config.id, generation: config.generation, os, version, features };
  return { config, directory, featureSnapshot, snapshot };
}

function countSnapshotOpens(t, path) {
  const open = fs.open;
  let count = 0;
  const mock = t.mock.method(fs, 'open', (file, ...args) => {
    if (file === path) count++;
    return open(file, ...args);
  });
  syncBuiltinESMExports();
  t.after(() => {
    mock.mock.restore();
    syncBuiltinESMExports();
  });
  return () => count;
}

test('runReporter keeps the original snapshot path during preflight validation', async (t) => {
  const { config, featureSnapshot: pathA, snapshot } = await fixture(t);
  const { featureSnapshot: pathB } = await fixture(t);
  const otherFeatures = { profile: 'agent', modules: { 'core.host': 'available' } };
  await writeFile(pathA, JSON.stringify(snapshot), { mode: 0o600 });
  await writeFile(pathB, JSON.stringify({ ...snapshot, features: otherFeatures }), { mode: 0o600 });
  const opensA = countSnapshotOpens(t, pathA);
  const reports = [];
  config.featureSnapshot = pathA;
  const pending = runReporter(config, {
    once: true, init: true, wait: unexpected, onError: unexpected,
    send: async (_url, _tls, body) => { reports.push(body); },
  });
  config.featureSnapshot = pathB;
  await pending;
  assert.equal(opensA(), 1);
  assert.equal(reports.length, 1);
  assert.equal(reports[0].preflight.requiredMiB, 1);
  assert.deepEqual(reports[0].features, features);
});

for (const [label, mode] of [
  ['--init --once', { once: true, init: true }],
  ['--once', { once: true }],
  ['--watch-once', { once: true, watchOnce: true }],
]) {
  const platform = { skip: mode.watchOnce === true && process.platform === 'win32' };
  for (const source of ['snapshot', 'static']) {
    test(`${label} reports ${source} features alongside the preflight probe`, platform, async (t) => {
      const { config, featureSnapshot, snapshot } = await fixture(t);
      if (!mode.init) {
        await runReporter(config, { once: true, init: true, send: async () => {}, wait: unexpected });
      }
      await writeFile(featureSnapshot, JSON.stringify(snapshot), { mode: 0o600 });
      const opens = countSnapshotOpens(t, featureSnapshot);
      const inputs = source === 'snapshot' ? { featureSnapshot } : { features };
      const phases = [];
      const operation = {
        operationId: '9e086592-247e-4cd3-9574-dcb31379b296',
        attempt: 1,
        expiresAt: new Date(Date.now() + 30_000).toISOString(),
      };
      const watchCallbacks = mode.watchOnce ? {
        lease: async (_url, _tls, { action }) => {
          phases.push(action);
          if (action === 'claim') {
            assert.equal(opens(), source === 'snapshot' ? 1 : 0);
            await writeFile(featureSnapshot, 'invalid after claim');
            return { state: 'leased', ...operation };
          }
          assert.equal(action, 'start');
          return { state: 'started', ...operation };
        },
        journal: async () => ({
          append: async (phase) => { phases.push(phase); },
          close: async () => { phases.push('close'); },
        }),
      } : { lease: unexpected, journal: unexpected };
      const sequence = mode.init ? 1 : 2;
      const result = await runReporter({ ...config, ...inputs }, {
        ...mode, ...watchCallbacks, wait: unexpected, onError: unexpected,
        send: async (_url, _tls, { preflight, ...body }) => {
          phases.push('report');
          assert.deepEqual(body, { id: config.id, generation: config.generation, os, version, sequence, features });
          assert.equal(preflight.requiredMiB, 1);
          assert.ok(['enough', 'insufficient'].includes(preflight.space));
        },
      });
      assert.equal(opens(), source === 'snapshot' ? 1 : 0);
      assert.deepEqual(result, mode.watchOnce ? { state: 'accepted' } : undefined);
      assert.deepEqual(phases, mode.watchOnce
        ? ['claim', 'start', 'sending', 'report', 'accepted', 'close'] : ['report']);
      assert.equal(JSON.parse(await readFile(config.state)).sequence, sequence);
    });
  }

  test(`${label} rejects an invalid snapshot before reporter side effects`, platform, async (t) => {
    const { config, directory, featureSnapshot, snapshot } = await fixture(t);
    if (!mode.init) {
      await runReporter(config, { once: true, init: true, send: async () => {}, wait: unexpected });
    }
    await writeFile(featureSnapshot, JSON.stringify({ ...snapshot, generation: snapshot.generation + 1 }), {
      mode: 0o600,
    });
    const files = (await readdir(directory)).sort();
    const state = mode.init ? undefined : await readFile(config.state);
    const opens = countSnapshotOpens(t, featureSnapshot);
    await assert.rejects(runReporter({ ...config, featureSnapshot }, {
      ...mode, lease: unexpected, journal: unexpected, send: unexpected, wait: unexpected, onError: unexpected,
    }), { message: 'Invalid feature snapshot' });
    assert.equal(opens(), 1);
    assert.deepEqual((await readdir(directory)).sort(), files);
    if (mode.init) {
      await assert.rejects(readFile(config.state), { code: 'ENOENT' });
    } else {
      assert.deepEqual(await readFile(config.state), state);
    }
  });
}
