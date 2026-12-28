import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { X509Certificate } from 'node:crypto';
import { lstat, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { parseArgs, runReadiness } from './report.mjs';

const run = promisify(execFile);
const cli = join(import.meta.dirname, 'report.mjs');
const startupError = '보고 실행 실패. 설정, TLS 및 상태를 확인하세요. 순번은 --check로 대조할 수 있습니다.';
const usage = '사용법: node report.mjs CONFIG [--once [--init] | --foreground | --check | --watch-once]';
const os = { darwin: 'macos', linux: 'linux', win32: 'windows' }[process.platform];
const features = { profile: 'full', modules: { terminal: 'available' } };

async function writeJson(path, value) {
  await writeFile(path, JSON.stringify(value), { mode: 0o600 });
}

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'rete-feature-snapshot-cli-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const cert = join(dir, 'synthetic-cert.pem');
  const key = join(dir, 'synthetic-key.pem');
  await run('openssl', [
    'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
    '-subj', '/CN=synthetic-feature-snapshot', '-keyout', key, '-out', cert,
  ], { timeout: 5_000 });

  const config = {
    endpoint: 'https://127.0.0.1:9444/api/management/reports',
    ca: cert, cert, key, id: 'synthetic-installation', generation: 1,
    state: join(dir, 'state.json'), featureSnapshot: join(dir, 'feature-status.json'),
  };
  return { dir, config };
}

async function assertNoState(config) {
  await assert.rejects(lstat(config.state), { code: 'ENOENT' });
  await assert.rejects(lstat(config.state + '.lock'), { code: 'ENOENT' });
}

async function assertStartupFailure(dir, config, flags = ['--once', '--init']) {
  const configPath = join(dir, 'report.json');
  await writeJson(configPath, config);
  await assert.rejects(run(process.execPath, [
    '--permission', '--allow-fs-read=*', '--allow-fs-write=*', cli, configPath, ...flags,
  ], { timeout: 5_000 }), (error) => {
    assert.equal(error.code, 1);
    assert.equal(error.stdout, '');
    assert.equal(error.stderr, startupError + '\n' + usage + '\n');
    return true;
  });
  await assertNoState(config);
}

test('CLI rejects featureSnapshot combined with each other feature source', async (t) => {
  const { dir, config } = await fixture(t);
  const { version } = JSON.parse(await readFile(new URL('../../client/package.json', import.meta.url), 'utf8'));
  const desktopManifest = join(dir, 'desktop-build.json');
  const frontendManifest = join(dir, 'module-chunks.json');
  await writeJson(config.featureSnapshot, {
    schemaVersion: 1, id: config.id, generation: config.generation, os, version, features,
  });
  await writeJson(desktopManifest, {
    schemaVersion: 1, version, os, profile: 'full', terminalExcluded: false, microphoneExcluded: false,
  });
  const modules = ['terminal', 'clipboard.text-image'];
  await writeJson(frontendManifest, {
    schemaVersion: 1, profile: 'full', profileRouteModules: modules, excludedRouteModules: [],
    files: ['terminal.js', 'clipboard.text-image.js'],
    boundaries: modules.map((module) => ({ module, present: true, files: [module + '.js'] })),
  });

  for (const conflictingSource of [{ features }, { desktopManifest }, { frontendManifest }]) {
    await t.test(Object.keys(conflictingSource)[0], async () => {
      await assertStartupFailure(dir, { ...config, ...conflictingSource });
    });
  }
});

test('CLI rejects missing or invalid initial snapshots with a fixed diagnostic and no state writes', async (t) => {
  const { dir, config } = await fixture(t);
  for (const featureSnapshot of [null, 'feature-status.json', join(dir, 'wrong-name.json')]) {
    await assertStartupFailure(dir, { ...config, featureSnapshot });
  }
  await assertStartupFailure(dir, config, ['--foreground']);
  await writeFile(config.featureSnapshot, 'private-synthetic-snapshot-content', { mode: 0o600 });
  await assertStartupFailure(dir, config);
});

test('--check ignores missing and malformed snapshots and leaves local sequence untouched', async (t) => {
  const { dir, config } = await fixture(t);
  assert.equal(parseArgs([join(dir, 'report.json'), '--check']).check, true);
  const result = { state: 'initial', hasReport: false, collectionOutage: false };
  async function check(localSequence) {
    let calls = 0;
    assert.deepEqual(await runReadiness(config, { send: async (url, _tls, body) => {
      calls++;
      assert.equal(url.href, config.endpoint);
      assert.deepEqual(body, { id: config.id, generation: config.generation, localSequence });
      return result;
    } }), result);
    assert.equal(calls, 1);
  }

  await check(null);
  await assertNoState(config);
  const fingerprint = new X509Certificate(await readFile(config.cert)).fingerprint256.replaceAll(':', '').toLowerCase();
  await writeJson(config.state, { id: config.id, generation: config.generation, fingerprint, sequence: 9 });
  const stateBefore = await readFile(config.state, 'utf8');
  await writeFile(config.featureSnapshot, 'private-synthetic-snapshot-content', { mode: 0o600 });
  await check(9);
  assert.equal(await readFile(config.state, 'utf8'), stateBefore);
  await assert.rejects(lstat(config.state + '.lock'), { code: 'ENOENT' });
});
