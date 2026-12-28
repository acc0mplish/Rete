import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { lstat, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { rootCertificates } from 'node:tls';
import { promisify } from 'node:util';

const run = promisify(execFile);
const usage = '사용법: node report.mjs CONFIG [--once [--init] | --foreground | --check | --watch-once]';
const startupError = '보고 실행 실패. 설정, TLS 및 상태를 확인하세요. 순번은 --check로 대조할 수 있습니다.';
const os = { darwin: 'macos', linux: 'linux', win32: 'windows' }[process.platform];
const build = {
  schemaVersion: 1, version: '87.0.1', os, profile: 'agent',
  terminalExcluded: true, microphoneExcluded: false,
};

async function fixture(t) {
  assert.ok(os);
  const dir = await mkdtemp(join(tmpdir(), 'rete-desktop-refresh-cli-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const ca = join(dir, 'fixture-ca.pem');
  const key = join(dir, 'fixture-key.pem');
  await writeFile(ca, rootCertificates[0], { mode: 0o600 });
  await writeFile(key, 'synthetic-unused-key', { mode: 0o600 });
  return {
    endpoint: 'https://127.0.0.1:9444/api/management/reports',
    ca, cert: ca, key, state: join(dir, 'fixture-state.json'),
    id: 'synthetic-installation', generation: 1,
    desktopManifest: join(dir, 'desktop-build.json'),
    refreshDesktopManifest: true,
  };
}

async function assertStartupFailure(config, configPath, flags = ['--once', '--init']) {
  await writeFile(configPath, JSON.stringify(config), { mode: 0o600 });
  await assert.rejects(run(process.execPath, [
    '--permission', '--allow-fs-read=*', '--allow-fs-write=*',
    join(import.meta.dirname, 'report.mjs'), configPath, ...flags,
  ], { timeout: 5_000 }), (error) => {
    assert.equal(error.code, 1);
    assert.equal(error.stdout, '');
    assert.equal(error.stderr, startupError + '\n' + usage + '\n');
    return true;
  });
  await assert.rejects(lstat(config.state), { code: 'ENOENT' });
  await assert.rejects(lstat(config.state + '.lock'), { code: 'ENOENT' });
}

test('CLI rejects malformed refresh settings before creating state or lock', async (t) => {
  const config = await fixture(t);
  const configPath = config.state + '.config';
  await writeFile(config.desktopManifest, JSON.stringify(build), { mode: 0o600 });
  for (const value of ['true', 1, null]) {
    await assertStartupFailure({ ...config, refreshDesktopManifest: value }, configPath);
  }
  const { desktopManifest, ...withoutManifest } = config;
  await assertStartupFailure(withoutManifest, configPath);
  await assertStartupFailure({
    ...config, features: { profile: 'full', modules: { terminal: 'available' } },
  }, configPath);
});

test('CLI reports initial refresh manifest failure without exposing fixture data', async (t) => {
  const config = await fixture(t);
  const configPath = config.state + '.config';
  await assertStartupFailure(config, configPath, ['--foreground']);
  await writeFile(config.desktopManifest, 'private-synthetic-manifest-content', { mode: 0o600 });
  await assertStartupFailure(config, configPath);
});
