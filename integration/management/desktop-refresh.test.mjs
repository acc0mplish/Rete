import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import fs, { mkdtemp, rename, rm, stat, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { runReadiness, runReporter } from './report.mjs';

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
const endpoint = 'https://127.0.0.1:9444/api/management/reports';
const initial = {
  schemaVersion: 1, version: '87.0.1',
  os: { darwin: 'macos', win32: 'windows', linux: 'linux' }[process.platform],
  profile: 'agent', terminalExcluded: true, microphoneExcluded: false,
};
const updated = { ...initial, version: '87.0.2', terminalExcluded: false };

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'rete-desktop-refresh-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const cert = join(dir, 'synthetic.pem');
  const config = {
    endpoint, ca: cert, cert, key: cert, id: 'pc1', generation: 1,
    state: join(dir, 'state.json'), desktopManifest: join(dir, 'desktop-build.json'),
    refreshDesktopManifest: true,
  };
  const manifest = config.desktopManifest;
  await writeFile(cert, certificate, { mode: 0o600 });
  async function replace(contents) {
    await writeFile(manifest + '.new', contents, { mode: 0o600 });
    await rename(manifest + '.new', manifest);
  }
  await replace(JSON.stringify(initial));
  return { config, manifest, replace, state: () => readFileSync(config.state, 'utf8') };
}

function mockFs(t, method, wrapper) {
  const original = fs[method];
  const mock = t.mock.method(fs, method, (...args) => wrapper(original, ...args));
  syncBuiltinESMExports();
  t.after(() => {
    mock.mock.restore();
    syncBuiltinESMExports();
  });
}

function assertReport(body, sequence, build) {
  assert.deepEqual(body, {
    id: 'pc1', generation: 1, os: build.os, sequence, version: build.version, desktopBuild: build,
  });
}

async function initialize(config) {
  await runReporter(config, {
    once: true, init: true, wait: assert.fail,
    send: (_, _tls, body) => assertReport(body, 1, initial),
  });
}

for (const refresh of [true, false, undefined]) {
  test(`periodic reporter keeps startup path and refresh option (${refresh})`, async (t) => {
    const { config, manifest, replace } = await fixture(t);
    if (refresh === undefined) delete config.refreshDesktopManifest;
    else config.refreshDesktopManifest = refresh;
    await initialize(config);
    const controller = new AbortController();
    let reads = 0;
    mockFs(t, 'open', (original, path, ...options) => {
      if (path === manifest) reads += 1;
      return original(path, ...options);
    });
    const reports = [];
    let waits = 0;
    await runReporter(config, {
      signal: controller.signal, onError: assert.fail,
      send: (_, _tls, body) => {
        reports.push(body);
        if (reports.length === 2) controller.abort();
      },
      wait: async () => {
        assert.equal(++waits, 1);
        await replace(JSON.stringify(updated));
        config.desktopManifest = manifest + '.missing';
        config.refreshDesktopManifest = !refresh;
      },
    });
    assert.equal(reports.length, 2);
    assertReport(reports[0], 2, initial);
    assertReport(reports[1], 3, refresh ? updated : initial);
    assert.equal(reads, refresh ? 2 : 1);
  });
}

test('consecutive bad rereads wait without publishing state or consuming a sequence', async (t) => {
  const { config, replace, state } = await fixture(t);
  await initialize(config);
  const controller = new AbortController();
  let checkpoint;
  let writes = 0;
  mockFs(t, 'rename', (original, from, to) => {
    if (to === config.state) writes += 1;
    return original(from, to);
  });
  const events = [];
  const errors = [];
  await runReporter(config, {
    signal: controller.signal,
    send: (_, _tls, body) => {
      events.push('send');
      assert.equal(JSON.parse(state()).sequence, body.sequence);
      if (body.sequence === 2) {
        assertReport(body, 2, initial);
        checkpoint = state();
        return;
      }
      assertReport(body, 3, updated);
      controller.abort();
    },
    onError: (error) => {
      events.push('error');
      errors.push(error.message);
      assert.equal(state(), checkpoint);
      assert.equal(writes, 1);
    },
    wait: async (delay) => {
      events.push('wait');
      assert.ok(delay >= 55_000 && delay <= 65_000);
      assert.equal(state(), checkpoint);
      const waits = events.filter((event) => event === 'wait').length;
      assert.ok(waits <= 3);
      if (waits === 1) await replace('{synthetic-invalid-json');
      if (waits === 2) await rm(config.desktopManifest);
      if (waits === 3) await replace(JSON.stringify(updated));
    },
  });
  assert.deepEqual(events, ['send', 'wait', 'error', 'wait', 'error', 'wait', 'send']);
  assert.equal(errors[0], errors[1]);
  assert.equal(errors[0], 'Desktop build manifest refresh failed');
  assert.equal(writes, 2);
  assert.equal(JSON.parse(state()).sequence, 3);
});

test('send failure consumes its sequence and the next cycle refreshes normally', async (t) => {
  const { config, replace, state } = await fixture(t);
  await initialize(config);
  const controller = new AbortController();
  const failure = new Error('synthetic send failure');
  const errors = [];
  const reports = [];
  let waits = 0;
  await runReporter(config, {
    signal: controller.signal,
    send: (_, _tls, body) => {
      reports.push(body);
      if (reports.length === 1) throw failure;
      controller.abort();
    },
    onError: (error) => errors.push(error),
    wait: async () => {
      assert.equal(++waits, 1);
      assert.equal(JSON.parse(state()).sequence, 2);
      await replace(JSON.stringify(updated));
    },
  });
  assert.equal(reports.length, 2);
  assertReport(reports[0], 2, initial);
  assertReport(reports[1], 3, updated);
  assert.deepEqual(errors, [failure]);
  assert.equal(JSON.parse(state()).sequence, 3);
});

for (const valid of [true, false]) {
  test(`abort during ${valid ? 'successful' : 'failed'} reread keeps state and releases lock`, async (t) => {
    const { config, manifest, replace, state } = await fixture(t);
    await initialize(config);
    const controller = new AbortController();
    let reads = 0;
    mockFs(t, 'open', (original, path, ...options) => {
      if (path === manifest && ++reads === 2) controller.abort();
      return original(path, ...options);
    });
    let checkpoint;
    let sends = 0;
    let waits = 0;
    await runReporter(config, {
      signal: controller.signal, onError: assert.fail,
      send: (_, _tls, body) => {
        assert.equal(++sends, 1);
        assertReport(body, 2, initial);
        checkpoint = state();
      },
      wait: async () => {
        assert.equal(++waits, 1);
        await replace(valid ? JSON.stringify(updated) : '{');
      },
    });
    assert.equal(reads, 2);
    assert.equal(sends, 1);
    assert.equal(waits, 1);
    assert.equal(state(), checkpoint);
    await replace(JSON.stringify(updated));
    await runReporter(config, {
      once: true, wait: assert.fail,
      send: (_, _tls, body) => assertReport(body, 3, updated),
    });
  });
}

test('abort after refreshed sequence save starts consumes sequence and suppresses send', async (t) => {
  const { config, replace, state } = await fixture(t);
  await initialize(config);
  const controller = new AbortController();
  let saves = 0;
  mockFs(t, 'rename', (original, from, to) => {
    if (to === config.state && ++saves === 2) controller.abort();
    return original(from, to);
  });
  let sends = 0;
  let waits = 0;
  await runReporter(config, {
    signal: controller.signal, onError: assert.fail,
    send: (_, _tls, body) => {
      assert.equal(++sends, 1);
      assertReport(body, 2, initial);
    },
    wait: async () => {
      assert.equal(++waits, 1);
      await replace(JSON.stringify(updated));
    },
  });
  assert.equal(saves, 2);
  assert.equal(sends, 1);
  assert.equal(waits, 1);
  assert.equal(JSON.parse(state()).sequence, 3);
  await runReporter(config, {
    once: true, wait: assert.fail,
    send: (_, _tls, body) => assertReport(body, 4, updated),
  });
});

test('invalid refresh configuration and invalid initial manifest leave state and lock absent', async (t) => {
  const { config, replace } = await fixture(t);
  const options = { once: true, init: true, send: assert.fail, wait: assert.fail, onError: assert.fail };
  const { desktopManifest, ...noDesktop } = config;
  for (const invalid of [
    ...[null, undefined, 1, 'false', {}].map((refreshDesktopManifest) => ({ ...config, refreshDesktopManifest })),
    noDesktop,
    { ...config, features: { profile: 'full', modules: { terminal: 'available' } } },
    { ...config, frontendManifest: join(tmpdir(), 'module-chunks.json') },
  ]) {
    await assert.rejects(runReporter(invalid, options), { message: 'Invalid reporter configuration' });
    await assert.rejects(stat(config.state), { code: 'ENOENT' });
    await assert.rejects(stat(config.state + '.lock'), { code: 'ENOENT' });
  }
  await replace('{');
  await assert.rejects(runReporter(config, options), { message: /^Invalid desktop build manifest/ });
  await assert.rejects(runReporter(config, { ...options, once: false, init: false }), {
    message: /^Invalid desktop build manifest/,
  });
  await assert.rejects(stat(config.state), { code: 'ENOENT' });
  await assert.rejects(stat(config.state + '.lock'), { code: 'ENOENT' });
});

test('check neither reads nor transmits desktop evidence or validates its options', async (t) => {
  const { config, manifest } = await fixture(t);
  await rm(manifest);
  let reads = 0;
  mockFs(t, 'lstat', (original, path, ...options) => {
    if (path === manifest) reads += 1;
    return original(path, ...options);
  });
  let sends = 0;
  await runReadiness({ ...config, refreshDesktopManifest: 'invalid' }, {
    send: (url, _tls, body) => {
      sends += 1;
      assert.equal(url.href, endpoint);
      assert.deepEqual(body, { id: 'pc1', generation: 1, localSequence: null });
    },
  });
  assert.equal(sends, 1);
  assert.equal(reads, 0);
});

test('init, once, and watch-once each use one initial manifest read', {
  skip: process.platform === 'win32' || !process.getuid,
}, async (t) => {
  const { config, manifest, replace, state } = await fixture(t);
  let reads = 0;
  mockFs(t, 'open', (original, path, ...options) => {
    if (path === manifest) reads += 1;
    return original(path, ...options);
  });
  await initialize(config);
  assert.equal(reads, 1);
  await replace(JSON.stringify(updated));
  let sends = 0;
  await runReporter(config, {
    once: true, wait: assert.fail,
    send: (_, _tls, body) => {
      sends += 1;
      assertReport(body, 2, updated);
    },
  });
  assert.equal(reads, 2);

  const expiresAt = new Date(Date.now() + 30_000).toISOString();
  const lease = { operationId: '00000000-0000-4000-8000-000000000001', attempt: 1, expiresAt };
  const events = [];
  const result = await runReporter(config, {
    once: true, watchOnce: true, wait: assert.fail,
    lease: async (_, _tls, claim) => {
      events.push(claim.action);
      assert.equal(claim.sequence, 3);
      if (claim.action === 'claim') {
        await replace('{');
        return { ...lease, state: 'leased' };
      }
      return { ...lease, state: 'started' };
    },
    journal: async () => ({
      append: (event) => events.push(event),
      close: () => events.push('close'),
    }),
    send: (_, _tls, body) => {
      sends += 1;
      assertReport(body, 3, updated);
    },
  });
  assert.deepEqual(result, { state: 'accepted' });
  assert.deepEqual(events, ['claim', 'start', 'sending', 'accepted', 'close']);
  assert.equal(reads, 3);
  assert.equal(sends, 2);
  assert.equal(JSON.parse(state()).sequence, 3);
});
