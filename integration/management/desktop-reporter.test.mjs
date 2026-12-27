import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { rootCertificates } from 'node:tls';
import { promisify } from 'node:util';
import { runReadiness, runReporter } from './report.mjs';

const build = {
  schemaVersion: 1, version: '87.0.1',
  os: { darwin: 'macos', win32: 'windows', linux: 'linux' }[process.platform],
  profile: 'agent', terminalExcluded: true, microphoneExcluded: false,
};

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'rete-desktop-report-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const cert = join(dir, 'cert.pem');
  await writeFile(cert, rootCertificates[0], { mode: 0o600 });
  return {
    endpoint: 'https://127.0.0.1:9444/api/management/reports',
    ca: cert, cert, key: cert, state: join(dir, 'state.json'), id: 'pc1', generation: 1,
    desktopManifest: join(dir, 'desktop-build.json'),
  };
}

test('desktop manifest supplies report version and stays fixed until restart', async (t) => {
  const config = await fixture(t);
  config.preflightProbe = { directory: dirname(config.state), requiredMiB: 1 };
  const json = JSON.stringify(build);
  await writeFile(config.desktopManifest, json.padEnd(4096));
  const replacement = { ...build, version: '87.0.2' };
  const controller = new AbortController();
  const reports = [];
  const send = (_url, _tls, body) => reports.push(body);
  await runReporter(config, { once: true, init: true, send });
  await runReporter(config, {
    signal: controller.signal,
    send: (...args) => {
      send(...args);
      if (reports.length === 3) controller.abort();
    },
    wait: async () => writeFile(config.desktopManifest, JSON.stringify(replacement)),
    onError: (error) => { throw error; },
  });
  await runReporter(config, { once: true, send });
  assert.deepEqual(reports.map((body) => body.sequence), [1, 2, 3, 4]);
  for (const [index, body] of reports.entries()) {
    const expected = index < 3 ? build : replacement;
    assert.deepEqual(Object.keys(body).sort(), ['desktopBuild', 'generation', 'id', 'os', 'preflight', 'sequence', 'version']);
    assert.deepEqual(body.desktopBuild, expected);
    assert.ok(Object.isFrozen(body.desktopBuild));
    assert.equal(body.version, expected.version);
    assert.equal(body.os, expected.os);
    assert.equal(body.preflight.requiredMiB, 1);
  }
});

test('invalid desktop evidence fails before state, lock, or send', async (t) => {
  const config = await fixture(t);
  const path = config.desktopManifest;
  const options = { once: true, init: true, send: assert.fail };
  await assert.rejects(runReporter(config, options), /Invalid desktop build manifest/);
  await mkdir(path);
  await assert.rejects(runReporter(config, options), /Invalid desktop build manifest/);
  await rm(path, { recursive: true });
  for (const invalid of [
    '{', Buffer.from([0xc0, 0xaf]), JSON.stringify(build).padEnd(4097),
    ...[
      { ...build, schemaVersion: 2 },
      { ...build, extra: true },
      { ...build, microphoneExcluded: undefined },
      { ...build, terminalExcluded: 1 },
      { ...build, os: build.os === 'linux' ? 'macos' : 'linux' },
    ].map((value) => JSON.stringify(value)),
  ]) {
    await writeFile(path, invalid);
    await assert.rejects(runReporter(config, options), /Invalid desktop build manifest/);
  }
  await writeFile(path, JSON.stringify(build));
  for (const override of [
    { features: { profile: 'full', modules: { terminal: 'available' } } },
    { frontendManifest: join(dirname(path), 'module-chunks.json') },
    { desktopManifest: undefined },
    { desktopManifest: 'desktop-build.json' },
    { desktopManifest: config.cert },
  ]) {
    await assert.rejects(runReporter({ ...config, ...override }, options), /Invalid (reporter configuration|desktop build manifest)/);
  }
  if (process.getuid) {
    const target = path + '.target';
    await writeFile(target, JSON.stringify(build));
    await rm(path);
    await symlink(target, path);
    await assert.rejects(runReporter(config, options), /Invalid desktop build manifest/);
  }
  await assert.rejects(stat(config.state), { code: 'ENOENT' });
  await assert.rejects(stat(config.state + '.lock'), { code: 'ENOENT' });
});

test('CLI rejects invalid desktop evidence without disclosing paths or contents', async (t) => {
  const config = await fixture(t);
  const path = config.state + '.config';
  const manifest = 'private-manifest-content';
  await writeFile(path, JSON.stringify(config));
  await writeFile(config.desktopManifest, manifest);
  await assert.rejects(promisify(execFile)(process.execPath, [
    join(import.meta.dirname, 'report.mjs'), path, '--once', '--init',
  ]), (error) => {
    assert.equal(error.code, 1);
    assert.equal(error.stdout, '');
    assert.match(error.stderr, /보고 실행 실패/);
    assert.ok(!error.stderr.includes(config.desktopManifest));
    assert.ok(!error.stderr.includes(manifest));
    return true;
  });
  await assert.rejects(stat(config.state), { code: 'ENOENT' });
  await assert.rejects(stat(config.state + '.lock'), { code: 'ENOENT' });
});

test('readiness sends only installation and sequence with desktop evidence configured', async (t) => {
  const config = await fixture(t);
  await runReadiness(config, {
    send: (url, _tls, body) => {
      assert.equal(url.href, config.endpoint);
      assert.deepEqual(body, { id: config.id, generation: config.generation, localSequence: null });
    },
  });
});
