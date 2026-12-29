import assert from 'node:assert/strict';
import { renameSync } from 'node:fs';
import { chmod, link, mkdir, rename, symlink, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { available, invalidSamples, linuxDesktopFixture, permission } from './tests/linux-desktop-fixture.mjs';

const linux = { skip: process.platform !== 'linux' };
const evidence = {
  session: 'wayland', capturePath: 'wlr', capture: 'available', input: 'available',
};

test('Linux desktop reports are opt-in and transition without retaining old evidence', linux, async (t) => {
  const f = await linuxDesktopFixture(t);
  await f.publish();
  await f.report({ configured: f.base });
  await f.report({ evidence, features: available });
  await f.publish({ capture: 'blocked', input: 'unknown' });
  await f.report({ evidence: { ...evidence, capture: 'blocked', input: 'unknown' }, features: permission });
  await f.publish({ capturePath: 'portal', input: 'approval-required' });
  await f.relay.publish({ status: 'ok' });
  await f.report({
    configured: { ...f.settings, relaySnapshot: f.relay.configured.relaySnapshot },
    evidence: { ...evidence, capturePath: 'portal', input: 'approval-required' },
    features: permission, observation: { pool: f.relay.pool, status: 'ok' },
  });
  await f.publish({ input: 'unknown' });
  await f.report({ evidence: { ...evidence, input: 'unknown' } });
  await unlink(f.path);
  await f.report();
});

test('Linux desktop rejects invalid sources, modes and builds before saving a sequence', linux, async (t) => {
  const f = await linuxDesktopFixture(t);
  const { settings } = f;
  const hostStream = new PassThrough();
  t.after(() => hostStream.destroy());
  const invalid = [
    ...[null, undefined, f.parent, 'linux-desktop.json', f.path + '/', f.path + '\0',
      f.parent + '/./linux-desktop.json', { path: f.path }].map((linuxDesktopSnapshot) => ({ linuxDesktopSnapshot })),
    { preflightProbe: undefined }, { preflightProbe: { directory: f.parent, requiredMiB: 0 } },
    { desktopManifest: undefined }, { desktopManifest: f.config.cert },
    { features: available }, { featureSnapshot: join(f.parent, 'feature-status.json') },
    { frontendManifest: join(f.parent, 'module-chunks.json') },
  ];
  const { desktopManifest: _manifest, preflightProbe: _probe, ...withoutBoth } = settings;
  await f.reject({ ...withoutBoth, desktopManifest: settings.desktopManifest });
  await f.reject({ ...withoutBoth, preflightProbe: settings.preflightProbe });
  for (const fields of invalid) await f.reject({ ...settings, ...fields });
  for (const fields of [{ profile: 'agent' }, { profile: 'controller' }, { os: 'macos' }, { version: '' }]) {
    await f.writeBuild(fields);
    await f.reject();
  }
  await unlink(f.manifest);
  await f.reject();
  await assert.rejects(f.readState(), { code: 'ENOENT' });
  await f.writeBuild();
  await f.publish();
  await f.report({ evidence, features: available });
  const state = await f.readState();
  for (const options of [{ once: false }, { watchOnce: true }, { once: false, hostStream }]) {
    await f.reject(settings, options);
    assert.deepEqual(await f.readState(), state);
  }
});

for (const [platform, os] of [['darwin', 'macos'], ['win32', 'windows']]) {
  test(`Linux desktop source is rejected on ${os}`, async (t) => {
    const f = await linuxDesktopFixture(t, { socket: false, os });
    const original = Object.getOwnPropertyDescriptor(process, 'platform');
    t.after(() => Object.defineProperty(process, 'platform', original));
    Object.defineProperty(process, 'platform', { ...original, value: platform });
    await f.reject();
    await assert.rejects(f.readState(), { code: 'ENOENT' });
  });
}

test('Linux desktop ignores invalid bindings, schema, and formats', linux, async (t) => {
  const f = await linuxDesktopFixture(t);
  for (const fields of invalidSamples) {
    await f.publish(fields);
    await f.report();
  }
  const sample = f.sample();
  const json = JSON.stringify(sample).slice(0, -1);
  const sessionId = JSON.stringify(sample.sessionId);
  for (const bytes of ['{', 'null', '[]', Buffer.from([0xc0, 0xaf]),
    json + `,"sessionId":${sessionId}}`, json + `,"session\\u0049d":${sessionId}}`]) {
    await f.write(bytes);
    await f.report();
  }
});

test('Linux desktop enforces sample size and freshness at read and transmit', linux, async (t) => {
  const f = await linuxDesktopFixture(t);
  const now = Date.now();
  const clock = t.mock.method(Date, 'now', () => now);
  for (const [age, size, valid] of [
    [0, 1024, true], [29_999, 1024, true], [30_000, 1024, false],
    [-1, 1024, false], [0, 1025, false],
  ]) {
    await f.write(JSON.stringify(f.sample({ sampledAt: now - age })).padEnd(size));
    await f.report(valid ? { evidence, features: available } : {});
  }
  await f.publish({ sampledAt: now });
  let readings = 0;
  clock.mock.mockImplementation(() => readings++ === 0 ? now : now + 30_000);
  await f.report();
  assert.ok(readings >= 2, 'Report must check freshness again before sending');
});

test('Linux desktop requires current session and display socket identity', linux, async (t) => {
  const f = await linuxDesktopFixture(t);
  await f.publish();
  for (const env of [
    { XDG_SESSION_TYPE: undefined }, { XDG_SESSION_TYPE: 'x11', DISPLAY: 'localhost:0' },
    { XDG_SESSION_ID: undefined }, { XDG_SESSION_ID: 'previous-login' },
    { WAYLAND_DISPLAY: undefined }, { WAYLAND_DISPLAY: './wayland-0' },
    { XDG_RUNTIME_DIR: './run' }, { XDG_RUNTIME_DIR: f.runtime + '/.' },
  ]) {
    f.env(env);
    await f.report();
  }
  f.env();
  for (const sessionId of ['', 'space here', 'a'.repeat(65)]) {
    f.env({ XDG_SESSION_ID: sessionId });
    await f.publish({ sessionId });
    await f.report();
  }
  f.env();
  await f.publish();
  await chmod(f.runtime, 0o750);
  await f.report();
  await chmod(f.runtime, 0o700);
  const moved = f.display + '.old';
  await rename(f.display, moved);
  await f.report();
  await symlink(moved, f.display);
  await f.report();
  await unlink(f.display);
  await writeFile(f.display, '');
  const fileKey = await f.statKey(f.display);
  await f.publish({ displayKey: fileKey });
  await f.report();
  await unlink(f.display);
  const newKey = await f.listen(f.display);
  await f.publish();
  await f.report();
  await f.publish({ displayKey: newKey });
  await f.report({ evidence, features: available });
});

test('Linux desktop ignores unsafe files, directories, and replacement during read', linux, async (t) => {
  const f = await linuxDesktopFixture(t);
  await f.publish();
  await chmod(f.path, 0o640);
  await f.report();
  await chmod(f.path, 0o600);
  const alias = f.path + '.alias';
  await link(f.path, alias);
  await f.report();
  await unlink(f.path);
  await symlink(alias, f.path);
  await f.report();
  await unlink(f.path);
  await mkdir(f.path);
  await f.report();
  await rename(f.path, f.path + '.directory');
  await f.publish();
  await chmod(f.parent, 0o750);
  await f.report();
  await chmod(f.parent, 0o700);
  await chmod(f.ancestor, 0o770);
  await f.report();
  await chmod(f.ancestor, 0o700);
  const replacement = f.path + '.replacement';
  await writeFile(replacement, JSON.stringify(f.sample()), { mode: 0o600 });
  const decode = TextDecoder.prototype.decode;
  let swapped = false;
  t.mock.method(TextDecoder.prototype, 'decode', function (input, options) {
    const value = decode.call(this, input, options);
    if (!swapped && value.includes('"sessionId"')) {
      renameSync(replacement, f.path);
      swapped = true;
    }
    return value;
  });
  await f.report();
  assert.equal(swapped, true);
  const moved = f.parent + '.old';
  await rename(f.parent, moved);
  await symlink(moved, f.parent);
  await f.report();
});
