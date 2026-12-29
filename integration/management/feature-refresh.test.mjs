import assert from 'node:assert/strict';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import fs, { mkdtemp, rename, rm, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { parseArgs, runReporter } from './report.mjs';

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

test('host stream requires explicit foreground flags and preserves existing argument results', () => {
  const config = 'reporter.json';
  const periodic = { config, once: false, init: false };
  assert.deepEqual(parseArgs([config]), periodic);
  assert.deepEqual(parseArgs([config, '--foreground']), periodic);
  assert.deepEqual(parseArgs([config, '--once', '--init']), { config, once: true, init: true });
  assert.deepEqual(parseArgs([config, '--check']), { ...periodic, check: true });
  assert.deepEqual(parseArgs([config, '--watch-once']), {
    config, once: true, init: false, watchOnce: true,
  });

  const usage = {
    message: 'Usage: node report.mjs CONFIG [--once [--init] | --foreground | --check | --watch-once]',
  };
  for (const flags of [
    ['--host-stream'],
    ['--foreground', '--host-stream=true'],
    ...['--once', '--init', '--check', '--watch-once', '--host-stream', '--foreground'].map(
      (flag) => ['--foreground', '--host-stream', flag],
    ),
  ]) {
    assert.throws(() => parseArgs([config, ...flags]), usage);
  }
  for (const flags of [['--foreground', '--host-stream'], ['--host-stream', '--foreground']]) {
    let parsed;
    assert.doesNotThrow(() => { parsed = parseArgs([config, ...flags]); });
    assert.deepEqual(parsed, { ...periodic, hostStream: true });
  }
});

const macOnly = { skip: process.platform !== 'darwin' };

test('host checks require exactly the foreground and host checks flags', () => {
  const config = 'reporter.json';
  const expected = { config, once: false, init: false, hostStream: true, hostChecks: true };
  assert.deepEqual(parseArgs([config, '--foreground', '--host-checks']), expected);
  assert.deepEqual(parseArgs([config, '--host-checks', '--foreground']), expected);

  for (const flags of [
    ['--host-checks'],
    ['--foreground', '--host-checks=true'],
    ...['--once', '--init', '--check', '--watch-once', '--host-stream', '--foreground', '--host-checks'].map(
      (flag) => ['--foreground', '--host-checks', flag],
    ),
  ]) {
    assert.throws(() => parseArgs([config, ...flags]), /^Error: Usage:/);
  }
});

function hostSample(t) {
  const input = new PassThrough();
  t.after(() => input.destroy());
  let sampledAt = Date.now() - 1000;
  function write(status, checks) {
    const snapshot = {
      ...initial,
      features: { profile: 'full', modules: { 'core.host': status } },
    };
    input.write(JSON.stringify({ sampledAt: sampledAt++, snapshot, checks }) + '\n');
    return snapshot;
  }
  async function end() {
    const ended = once(input, 'end');
    input.end();
    input.resume();
    await ended;
  }
  return { input, write, end };
}

async function hostChecksFixture(t) {
  const { config: { featureSnapshot: _, ...config }, state } = await fixture(t);
  const directory = join(config.state, '..');
  config.preflightProbe = { directory, requiredMiB: 2 };
  mockFs(t, 'statfs', async (_original, path, options) => {
    assert.equal(path, directory);
    assert.deepEqual(options, { bigint: true });
    return { bavail: 512n, bsize: 4096n };
  });
  const preflight = {
    arch: ['x64', 'arm64'].includes(process.arch) ? process.arch : 'other',
    requiredMiB: 2,
    space: 'enough',
  };
  return { config, state, preflight };
}

test('host checks reject invalid options and missing or invalid preflight configuration', macOnly, async (t) => {
  const { config, state } = await hostChecksFixture(t);
  const { input } = hostSample(t);
  const { preflightProbe, ...withoutProbe } = config;
  const checkpoint = state();

  for (const [settings, options] of [
    [config, { hostChecks: true }],
    [withoutProbe, { hostChecks: true, hostStream: input }],
    [{ ...config, preflightProbe: { ...preflightProbe, requiredMiB: 0 } }, { hostChecks: true, hostStream: input }],
    ...[null, 1, 'true'].map((hostChecks) => [config, { hostChecks, hostStream: input }]),
  ]) {
    await assert.rejects(runReporter(settings, {
      ...options, send: assert.fail, wait: assert.fail, onError: assert.fail,
    }), isPlainReporterError);
    assert.equal(state(), checkpoint);
    assert.equal(input.listenerCount('data'), 0);
  }
});

test('host checks report each permission combination with measured space and successive sequences', macOnly, async (t) => {
  const { config, state, preflight } = await hostChecksFixture(t);
  const { input, write } = hostSample(t);
  const controller = new AbortController();
  const combinations = [
    [false, false, 'permission-required', 'unknown', 'unknown'],
    [true, false, 'permission-required', 'granted', 'unknown'],
    [false, true, 'permission-required', 'unknown', 'granted'],
    [true, true, 'available', 'granted', 'granted'],
    [false, false, 'permission-required', 'unknown', 'unknown'],
  ];
  const expected = [];
  const reports = [];
  function writeCycle(index) {
    const [screen, inputGranted, status, screenResult, inputResult] = combinations[index];
    const snapshot = write(status, { screen, input: inputGranted });
    expected.push({
      ...expectedReport(index + 2, snapshot),
      preflight: { ...preflight, screen: screenResult, input: inputResult },
    });
  }

  writeCycle(0);
  await runReporter(config, {
    hostStream: input, hostChecks: true, signal: controller.signal, onError: assert.fail,
    send: (_, _tls, body) => {
      reports.push(body);
      if (reports.length === combinations.length) controller.abort();
    },
    wait: async () => {
      assert.equal(reports.length, expected.length);
      writeCycle(reports.length);
    },
  });
  assert.deepEqual(reports, expected);
  assert.equal(JSON.parse(state()).sequence, combinations.length + 1);
});

test('ordinary host stream rejects detailed samples and keeps probe permissions unknown', macOnly, async (t) => {
  const { config, state, preflight } = await hostChecksFixture(t);
  const { input, write } = hostSample(t);
  const controller = new AbortController();
  const checkpoint = state();
  const errors = [];
  const reports = [];
  let legacy;
  write('available', { screen: true, input: true });

  await runReporter(config, {
    hostStream: input, signal: controller.signal,
    send: (_, _tls, body) => {
      reports.push(body);
      controller.abort();
    },
    onError: (error) => errors.push(error),
    wait: async () => {
      assert.equal(errors.length, 1);
      assert.deepEqual(reports, []);
      assert.equal(state(), checkpoint);
      assert.equal(legacy, undefined);
      legacy = write('available');
    },
  });
  assert.deepEqual(errors.map((error) => error.message), ['Feature snapshot refresh failed']);
  assert.deepEqual(reports, [{
    ...expectedReport(2, legacy),
    preflight: { ...preflight, screen: 'unknown', input: 'unknown' },
  }]);
  assert.equal(JSON.parse(state()).sequence, 2);
});

test('host checks skip a sample replaced during sequence save and recover using the next sequence', macOnly, async (t) => {
  const { config, state, preflight } = await hostChecksFixture(t);
  const { input, write } = hostSample(t);
  const controller = new AbortController();
  const reports = [];
  const errors = [];
  let saves = 0;
  let replacement;
  let waits = 0;
  write('available', { screen: true, input: true });
  mockFs(t, 'rename', (original, from, to) => {
    if (to === config.state && ++saves === 1) {
      replacement = write('permission-required', { screen: false, input: true });
    }
    return original(from, to);
  });

  await runReporter(config, {
    hostStream: input, hostChecks: true, signal: controller.signal,
    send: (_, _tls, body) => {
      reports.push(body);
      if (body.sequence === 3) controller.abort();
    },
    onError: (error) => errors.push(error),
    wait: async () => {
      assert.equal(++waits, 1);
      assert.equal(saves, 1);
      assert.equal(JSON.parse(state()).sequence, 2);
      assert.deepEqual(reports, []);
      assert.deepEqual(errors.map((error) => error.message), ['Feature snapshot refresh failed']);
      isPlainReporterError(errors[0]);
    },
  });
  assert.equal(waits, 1);
  assert.equal(saves, 2);
  assert.equal(errors.length, 1);
  assert.deepEqual(reports, [{
    ...expectedReport(3, replacement),
    preflight: { ...preflight, screen: 'unknown', input: 'granted' },
  }]);
  assert.equal(JSON.parse(state()).sequence, 3);
});

function isPlainReporterError(error) {
  assert.equal(error.constructor, Error);
  assert.ok(error.message.length > 0);
  assert.equal(error.cause, undefined);
  return true;
}

test('host stream rejects reporter mode and feature source combinations', macOnly, async (t) => {
  const { config: { featureSnapshot, ...config }, state } = await fixture(t);
  const checkpoint = state();
  const frontendManifest = join(config.state, '..', 'module-chunks.json');
  const desktopManifest = join(config.state, '..', 'desktop-build.json');
  const sourceReads = [];
  mockFs(t, 'lstat', (original, path, ...options) => {
    if ([featureSnapshot, frontendManifest, desktopManifest].includes(path)) sourceReads.push(path);
    return original(path, ...options);
  });
  for (const { settings, options } of [
    { options: { once: true } },
    { options: { once: true, init: true } },
    { options: { once: true, watchOnce: true } },
    { settings: { features: initial.features } },
    { settings: { featureSnapshot } },
    { settings: { frontendManifest } },
    { settings: { desktopManifest } },
  ]) {
    const { input } = hostSample(t);
    await assert.rejects(runReporter({ ...config, ...settings }, {
      ...options, hostStream: input, send: assert.fail, wait: assert.fail, onError: assert.fail,
    }), isPlainReporterError);
    assert.deepEqual(sourceReads, []);
    assert.equal(state(), checkpoint);
  }
});

test('host stream refreshes permissions, skips a broken cycle, and stops at EOF', macOnly, async (t) => {
  const { config: { featureSnapshot: _, ...config }, state } = await fixture(t);
  const { input, write, end } = hostSample(t);
  const first = write('permission-required');
  let second;
  let checkpoint;
  const events = [];
  const reports = [];
  const errors = [];
  let waits = 0;
  await assert.rejects(runReporter(config, {
    hostStream: input,
    send: (_, _tls, body) => {
      reports.push(body);
      events.push('send');
      if (reports.length === 1) checkpoint = state();
    },
    onError: (error) => {
      errors.push(error);
      events.push('error');
      assert.equal(state(), checkpoint);
    },
    wait: async () => {
      events.push('wait');
      switch (++waits) {
        case 1:
          assert.deepEqual(reports, [expectedReport(2, first)]);
          input.write('{synthetic-private-content\n');
          break;
        case 2:
          assert.equal(state(), checkpoint);
          second = write('available');
          break;
        case 3:
          await end();
          break;
        default:
          assert.fail('Unexpected report cycle');
      }
    },
  }), isPlainReporterError);
  assert.deepEqual(events, ['send', 'wait', 'error', 'wait', 'send', 'wait']);
  assert.deepEqual(reports, [expectedReport(2, first), expectedReport(3, second)]);
  assert.deepEqual(errors.map((error) => error.message), ['Feature snapshot refresh failed']);
  assert.equal(errors[0].cause, undefined);
  assert.ok(!errors[0].stack.includes('synthetic-private-content'));
  assert.equal(JSON.parse(state()).sequence, 3);
});

test('host stream EOF immediately aborts the periodic wait', macOnly, async (t) => {
  const { config: { featureSnapshot: _, ...config }, state } = await fixture(t);
  const { input, write, end } = hostSample(t);
  const first = write('available');
  const reports = [];
  const errors = [];
  let abortedBeforeReturn;
  await assert.rejects(runReporter(config, {
    hostStream: input,
    send: (_, _tls, body) => reports.push(body),
    onError: (error) => errors.push(error),
    wait: async (_delay, _value, options) => {
      await end();
      abortedBeforeReturn = options.signal.aborted;
    },
  }), (error) => {
    assert.equal(error.message, 'Host feature stream ended');
    return isPlainReporterError(error);
  });
  assert.equal(abortedBeforeReturn, true);
  assert.deepEqual(reports, [expectedReport(2, first)]);
  assert.deepEqual(errors, []);
  assert.equal(JSON.parse(state()).sequence, 2);
  for (const event of ['data', 'end', 'close', 'error']) {
    assert.equal(input.listenerCount(event), 0, event);
  }
});

for (const termination of ['EOF', 'input error']) {
  test(`host stream ${termination} immediately aborts an in-flight send`, macOnly, async (t) => {
    const { config: { featureSnapshot: _, ...config }, state } = await fixture(t);
    const { input, write, end } = hostSample(t);
    const first = write('available');
    const reports = [];
    const errors = [];
    let waits = 0;
    let abortedBefore;
    let abortedAfter;
    await assert.rejects(runReporter(config, {
      hostStream: input,
      send: async (_, _tls, body, signal) => {
        reports.push(body);
        abortedBefore = signal?.aborted;
        if (termination === 'EOF') await end();
        else input.emit('error', new Error('synthetic-private-input'));
        abortedAfter = signal?.aborted;
        throw new Error('synthetic-private-send');
      },
      onError: (error) => errors.push(error),
      wait: async () => { waits += 1; },
    }), (error) => {
      assert.equal(error.message, 'Host feature stream ended');
      assert.ok(!error.stack.includes('synthetic-private'));
      return isPlainReporterError(error);
    });
    assert.equal(abortedBefore, false);
    assert.equal(abortedAfter, true);
    assert.deepEqual(reports, [expectedReport(2, first)]);
    assert.deepEqual(errors, []);
    assert.equal(waits, 0);
    assert.equal(JSON.parse(state()).sequence, 2);
  });
}

test('host stream EOF during a sequence save preserves the save and prevents sending', macOnly, async (t) => {
  const { config: { featureSnapshot: _, ...config }, state } = await fixture(t);
  const { input, write, end } = hostSample(t);
  write('available');
  let saves = 0;
  mockFs(t, 'rename', async (original, from, to) => {
    if (to === config.state) {
      saves += 1;
      await end();
    }
    return original(from, to);
  });
  const reports = [];
  await assert.rejects(runReporter(config, {
    hostStream: input, onError: assert.fail, wait: assert.fail,
    send: (_, _tls, body) => reports.push(body),
  }), isPlainReporterError);
  assert.equal(saves, 1);
  assert.deepEqual(reports, []);
  assert.equal(JSON.parse(state()).sequence, 2);
});
