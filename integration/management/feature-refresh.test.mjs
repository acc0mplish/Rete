import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import fs, { mkdtemp, rename, rm, writeFile } from 'node:fs/promises';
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
const initial = {
  schemaVersion: 1, id: 'synthetic-pc', generation: 1,
  os: { darwin: 'macos', win32: 'windows', linux: 'linux' }[process.platform],
  version: JSON.parse(readFileSync(new URL('../../client/package.json', import.meta.url), 'utf8')).version,
  features: { profile: 'controller', modules: { terminal: 'permission-required', 'core.host': 'not-applicable' } },
};
const updated = {
  ...initial,
  features: { ...initial.features, modules: { ...initial.features.modules, terminal: 'available' } },
};

function expectedReport(sequence, { id, generation, os, version, features }) {
  return { id, generation, os, version, sequence, features };
}

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'rete-feature-refresh-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const cert = join(dir, 'synthetic.pem');
  const snapshot = join(dir, 'feature-status.json');
  const config = {
    endpoint: 'https://127.0.0.1:9444/api/management/reports',
    ca: cert, cert, key: cert, id: initial.id, generation: initial.generation,
    state: join(dir, 'state.json'), featureSnapshot: snapshot,
  };
  await writeFile(cert, certificate, { mode: 0o600 });
  async function replace(contents) {
    await writeFile(snapshot + '.new', contents, { mode: 0o600 });
    await rename(snapshot + '.new', snapshot);
  }
  await replace(JSON.stringify(initial));
  const reports = [];
  await runReporter(config, {
    once: true, init: true, wait: assert.fail,
    send: (_, _tls, body) => reports.push(body),
  });
  assert.deepEqual(reports, [expectedReport(1, initial)]);
  return { config, snapshot, replace, state: () => readFileSync(config.state, 'utf8') };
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

test('periodic reports read once per cycle and keep the startup snapshot path', async (t) => {
  const { config, snapshot, replace } = await fixture(t);
  const alternate = join(snapshot, '..', 'alternate');
  await fs.mkdir(alternate);
  const alternateSnapshot = join(alternate, 'feature-status.json');
  await writeFile(alternateSnapshot, JSON.stringify(initial), { mode: 0o600 });
  const controller = new AbortController();
  const opens = [];
  mockFs(t, 'open', (original, path, ...options) => {
    if (path === snapshot || path === alternateSnapshot) opens.push(path);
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
      config.featureSnapshot = alternateSnapshot;
    },
  });
  assert.deepEqual(reports, [expectedReport(2, initial), expectedReport(3, updated)]);
  assert.deepEqual(opens, [snapshot, snapshot]);
  assert.equal(waits, 1);
});

test('broken snapshots emit one sanitized error per cycle and recover without sequence gaps', async (t) => {
  const { config, snapshot, replace, state } = await fixture(t);
  const controller = new AbortController();
  let writes = 0;
  mockFs(t, 'rename', (original, from, to) => {
    if (to === config.state) writes += 1;
    return original(from, to);
  });
  const events = [];
  const reports = [];
  const errors = [];
  let checkpoint;
  let waits = 0;
  await runReporter(config, {
    signal: controller.signal,
    send: (_, _tls, body) => {
      events.push('send');
      reports.push(body);
      if (reports.length === 1) checkpoint = state();
      else controller.abort();
    },
    onError: (error) => {
      events.push('error');
      errors.push(error);
      assert.equal(state(), checkpoint);
      assert.equal(writes, 1);
    },
    wait: async (delay, value, options) => {
      events.push('wait');
      assert.ok(delay >= 55_000 && delay <= 65_000);
      assert.equal(value, undefined);
      assert.equal(options.signal, controller.signal);
      assert.equal(state(), checkpoint);
      assert.equal(writes, 1);
      switch (++waits) {
        case 1: await replace('{synthetic-private-content'); break;
        case 2: await rm(snapshot); break;
        case 3: await replace(JSON.stringify({ ...updated, generation: initial.generation + 1 })); break;
        case 4: await replace(JSON.stringify(updated)); break;
        default: assert.fail('Unexpected report cycle');
      }
    },
  });
  assert.deepEqual(events, ['send', 'wait', 'error', 'wait', 'error', 'wait', 'error', 'wait', 'send']);
  assert.deepEqual(reports, [expectedReport(2, initial), expectedReport(3, updated)]);
  assert.deepEqual(errors.map((error) => error.message), Array(3).fill('Feature snapshot refresh failed'));
  for (const error of errors) {
    assert.ok(error instanceof Error);
    assert.equal(error.cause, undefined);
    assert.ok(!error.stack.includes(snapshot));
    assert.ok(!error.stack.includes('synthetic-private-content'));
  }
  assert.equal(writes, 2);
  assert.equal(JSON.parse(state()).sequence, 3);
});

test('send failure consumes its saved sequence before the next snapshot refresh', async (t) => {
  const { config, replace, state } = await fixture(t);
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
  assert.deepEqual(errors, [failure]);
  assert.deepEqual(reports, [expectedReport(2, initial), expectedReport(3, updated)]);
  assert.equal(JSON.parse(state()).sequence, 3);
});

for (const valid of [true, false]) {
  test(`abort during a ${valid ? 'valid' : 'malformed'} reread skips saving and sending`, async (t) => {
    const { config, snapshot, replace, state } = await fixture(t);
    const controller = new AbortController();
    let reads = 0;
    mockFs(t, 'open', async (original, path, ...options) => {
      const file = await original(path, ...options);
      if (path === snapshot && ++reads === 2) controller.abort();
      return file;
    });
    const reports = [];
    let checkpoint;
    let waits = 0;
    await runReporter(config, {
      signal: controller.signal, onError: assert.fail,
      send: (_, _tls, body) => {
        reports.push(body);
        checkpoint = state();
      },
      wait: async () => {
        assert.equal(++waits, 1);
        await replace(valid ? JSON.stringify(updated) : '{');
      },
    });
    assert.equal(reads, 2);
    assert.deepEqual(reports, [expectedReport(2, initial)]);
    assert.equal(waits, 1);
    assert.equal(state(), checkpoint);
    assert.equal(JSON.parse(state()).sequence, 2);

    await replace(JSON.stringify(updated));
    await runReporter(config, {
      once: true, wait: assert.fail,
      send: (_, _tls, body) => reports.push(body),
    });
    assert.deepEqual(reports, [expectedReport(2, initial), expectedReport(3, updated)]);
  });
}

test('sequence save failure after a valid refresh stops the reporter', async (t) => {
  const { config, replace, state } = await fixture(t);
  const failure = new Error('synthetic save failure');
  let saves = 0;
  mockFs(t, 'rename', (original, from, to) => {
    if (to === config.state && ++saves === 2) throw failure;
    return original(from, to);
  });
  const reports = [];
  let waits = 0;
  await assert.rejects(runReporter(config, {
    onError: assert.fail,
    send: (_, _tls, body) => reports.push(body),
    wait: async () => {
      assert.equal(++waits, 1);
      await replace(JSON.stringify(updated));
    },
  }), (error) => error === failure);
  assert.equal(saves, 2);
  assert.equal(waits, 1);
  assert.deepEqual(reports, [expectedReport(2, initial)]);
  assert.equal(JSON.parse(state()).sequence, 2);
});

test('abort after a refreshed sequence save starts preserves the save and skips sending', async (t) => {
  const { config, replace, state } = await fixture(t);
  const controller = new AbortController();
  let saves = 0;
  mockFs(t, 'rename', (original, from, to) => {
    if (to === config.state && ++saves === 2) controller.abort();
    return original(from, to);
  });
  const reports = [];
  let waits = 0;
  await runReporter(config, {
    signal: controller.signal, onError: assert.fail,
    send: (_, _tls, body) => reports.push(body),
    wait: async () => {
      assert.equal(++waits, 1);
      await replace(JSON.stringify(updated));
    },
  });
  assert.equal(saves, 2);
  assert.equal(waits, 1);
  assert.deepEqual(reports, [expectedReport(2, initial)]);
  assert.equal(JSON.parse(state()).sequence, 3);
});
