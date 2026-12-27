import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { EventEmitter, once } from 'node:events';
import { chmod, link, mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { PassThrough } from 'node:stream';
import { rootCertificates } from 'node:tls';
import { test } from 'node:test';
import { probePlatform } from './probe-platform.mjs';
import { parseArgs, runReporter, sendReport } from './report.mjs';

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'rete-report-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const cert = join(dir, 'cert.pem');
  await writeFile(cert, rootCertificates[0], { mode: 0o600 });
  return {
    endpoint: 'https://127.0.0.1:9444/api/management/reports',
    ca: cert, cert, key: cert, state: join(dir, 'state.json'), id: 'pc1', generation: 1,
  };
}

test('initialization requires explicit single-report consent', () => {
  assert.deepEqual(parseArgs(['config', '--init', '--once']), { config: 'config', init: true, once: true });
  assert.deepEqual(parseArgs(['config', '--once']), { config: 'config', init: false, once: true });
  assert.equal(parseArgs(['config', '--foreground']).once, false);
  for (const args of [[], ['config', '--init'], ['config', '--once', '--foregound']]) {
    assert.throws(() => parseArgs(args), /Usage/);
  }
});

test('missing state and off-loopback endpoint produce no report', async (t) => {
  const config = await fixture(t);
  const send = () => assert.fail('Unexpected report');
  await assert.rejects(runReporter(config, { once: true, send }), { code: 'ENOENT' });
  await assert.rejects(runReporter({ ...config, endpoint: config.endpoint.replace('127.0.0.1', 'localhost') },
    { once: true, init: true, send }), /Invalid reporter configuration/);
  await assert.rejects(stat(config.state), { code: 'ENOENT' });
});

test('state is persisted before sending and a failed report consumes its sequence', async (t) => {
  const config = await fixture(t);
  const sequences = [];
  const { version } = JSON.parse(await readFile(new URL('../../client/package.json', import.meta.url), 'utf8'));
  const send = async (url, tls, body) => {
    assert.equal(url.href, config.endpoint);
    assert.equal(tls.cert.toString(), rootCertificates[0]);
    assert.deepEqual(Object.keys(body).sort(), ['generation', 'id', 'os', 'sequence', 'version']);
    assert.equal(body.id, config.id);
    assert.equal(body.generation, config.generation);
    assert.equal(body.os, { win32: 'windows', darwin: 'macos', linux: 'linux' }[process.platform]);
    assert.equal(body.version, version);
    const state = JSON.parse(await readFile(config.state, 'utf8'));
    assert.equal(state.sequence, body.sequence);
    sequences.push(body.sequence);
    if (body.sequence === 1) throw new Error('Connection lost');
  };
  await assert.rejects(runReporter(config, { once: true, init: true, send }), /Connection lost/);
  if (process.getuid) assert.equal((await stat(config.state)).mode & 0o777, 0o600);
  await assert.rejects(runReporter(config, { once: true, init: true, send }), { code: 'EEXIST' });
  await assert.rejects(runReporter({ ...config, generation: 2 }, { once: true, send }), /installation binding/);
  await runReporter(config, { once: true, send });
  assert.deepEqual(sequences, [1, 2]);
});

test('foreground process holds the state lock until shutdown', async (t) => {
  const config = await fixture(t);
  await runReporter(config, { once: true, init: true, send: async () => {} });
  const controller = new AbortController();
  const sent = [];
  await runReporter(config, {
    signal: controller.signal,
    send: async (_url, _tls, body) => sent.push(body.sequence),
    wait: async (delay, _value, { signal }) => {
      assert.ok(delay >= 55_000 && delay <= 65_000);
      assert.equal(signal, controller.signal);
      await assert.rejects(
        runReporter(config, { once: true, send: () => assert.fail('Competing report') }),
        /Reporter already running/,
      );
      controller.abort();
    },
  });
  assert.deepEqual(sent, [2]);
  await runReporter(config, { once: true, send: async (_url, _tls, body) => {
    assert.equal(body.sequence, 3);
  } });
});

test('explicit features are snapshotted for every report in a run', async (t) => {
  const config = await fixture(t);
  await runReporter(config, { once: true, init: true, send: async () => {} });
  config.features = { profile: 'controller', modules: { 'core.host': 'not-applicable' } };
  const expected = structuredClone(config.features);
  const controller = new AbortController();
  const sequences = [];
  const running = runReporter(config, {
    signal: controller.signal,
    send: async (_url, _tls, body) => {
      assert.deepEqual(body.features, expected);
      sequences.push(body.sequence);
      if (body.sequence === 3) controller.abort();
    },
    wait: async () => {},
    onError: (error) => { throw error; },
  });
  config.features.profile = 'full';
  config.features.modules['core.host'] = 'available';
  await running;
  assert.deepEqual(sequences, [2, 3]);
});

test('invalid explicit features fail before creating or advancing reporter state', async (t) => {
  const config = await fixture(t);
  for (const features of [undefined, null, {}, { profile: 'controller', modules: { 'core.host': 'available' } }]) {
    await assert.rejects(runReporter({ ...config, features }, { once: true, init: true, send: assert.fail }),
      /Invalid reporter configuration/);
  }
  await assert.rejects(stat(config.state), { code: 'ENOENT' });
  await assert.rejects(stat(config.state + '.lock'), { code: 'ENOENT' });
  await runReporter(config, { once: true, init: true, send: async () => {} });
  const state = await readFile(config.state, 'utf8');
  await assert.rejects(runReporter({ ...config, features: null }, { once: true, send: assert.fail }),
    /Invalid reporter configuration/);
  assert.equal(await readFile(config.state, 'utf8'), state);
});

function buildManifest(profile, excludedRouteModules = []) {
  const modules = ['terminal', 'clipboard.text-image'];
  const profileRouteModules = profile === 'agent' ? ['terminal'] : modules;
  const boundaries = modules.map((module) => {
    const present = profileRouteModules.includes(module) && !excludedRouteModules.includes(module);
    return { module, present, files: present ? [`assets/${module}.js`] : [] };
  });
  return {
    schemaVersion: 1, profile, profileRouteModules, excludedRouteModules, boundaries,
    excludedModules: excludedRouteModules,
    files: boundaries.flatMap((row) => row.files),
  };
}

test('frontend manifests report only the selected build profile and module flags', async (t) => {
  const config = await fixture(t);
  config.frontendManifest = join(dirname(config.state), 'module-chunks.json');
  for (const [index, [profile, excluded, terminal, clipboard]] of [
    ['full', [], true, true],
    ['controller', [], true, true],
    ['agent', [], true, false],
    ['full', ['media.mic'], true, true],
    ['full', ['terminal'], false, true],
  ].entries()) {
    await writeFile(config.frontendManifest, JSON.stringify(buildManifest(profile, excluded)));
    await runReporter(config, {
      once: true, init: index === 0,
      send: async (_url, _tls, body) => {
        assert.deepEqual(Object.keys(body).sort(), ['frontendBuild', 'generation', 'id', 'os', 'sequence', 'version']);
        assert.deepEqual(body.frontendBuild, { profile, terminal, clipboard });
      },
    });
  }
});

test('frontend route membership ignores duplicates and exclusion order', async (t) => {
  const config = await fixture(t);
  config.frontendManifest = join(dirname(config.state), 'module-chunks.json');
  const manifest = buildManifest('full', ['media.mic', 'terminal', 'terminal']);
  manifest.profileRouteModules.push('terminal', 'clipboard.text-image');
  manifest.excludedModules = ['terminal', 'media.mic', 'terminal', 'terminal'];
  await writeFile(config.frontendManifest, JSON.stringify(manifest));
  await runReporter(config, {
    once: true, init: true,
    send: async (_url, _tls, body) => {
      assert.deepEqual(body.frontendBuild, { profile: 'full', terminal: false, clipboard: true });
    },
  });
});

test('frontend manifest is read once for a reporting run', async (t) => {
  const config = await fixture(t);
  const controller = new AbortController();
  config.frontendManifest = join(dirname(config.state), 'module-chunks.json');
  await writeFile(config.frontendManifest, JSON.stringify(buildManifest('full')));
  await runReporter(config, { once: true, init: true, send: async () => {} });
  let reports = 0;
  await runReporter(config, {
    signal: controller.signal,
    onError: (error) => { throw error; },
    wait: async () => writeFile(config.frontendManifest, JSON.stringify(buildManifest('agent'))),
    send: async (_url, _tls, body) => {
      assert.deepEqual(body.frontendBuild, { profile: 'full', terminal: true, clipboard: true });
      assert.ok(Object.isFrozen(body.frontendBuild));
      if (++reports === 2) controller.abort();
    },
  });
  assert.equal(reports, 2);
});

test('invalid frontend manifests leave reporter state and lock untouched', async (t) => {
  const config = await fixture(t);
  const path = join(dirname(config.state), 'module-chunks.json');
  const options = { once: true, init: true, send: assert.fail };
  const full = buildManifest('full');
  const missingClipboard = buildManifest('agent');
  const noTerminal = buildManifest('full', ['terminal']);
  const invalid = [
    '{',
    Buffer.from([0xc0, 0xaf]),
    Buffer.alloc(1024 * 1024 + 1, 0x20),
    ...[
      { ...full, schemaVersion: 2 },
      { ...full, profile: 'web-console' },
      { ...full, boundaries: full.boundaries.slice(1) },
      { ...full, boundaries: [...full.boundaries, full.boundaries[0]] },
      { ...full, excludedRouteModules: ['terminal'], excludedModules: ['terminal'] },
      { ...buildManifest('agent', ['media.mic']), profile: 'full' },
      { ...noTerminal, profileRouteModules: ['clipboard.text-image'] },
      { ...buildManifest('full', ['clipboard.text-image']), profile: 'agent' },
      { ...buildManifest('full', ['media.mic', 'terminal']), excludedModules: ['media.mic'] },
      { ...buildManifest('agent', ['media.mic']), excludedModules: ['media.mic', 'clipboard.text-image'] },
      { ...full, boundaries: [{ ...full.boundaries[0], present: 1 }, full.boundaries[1]] },
      { ...noTerminal, boundaries: [{ ...noTerminal.boundaries[0], present: null }, noTerminal.boundaries[1]] },
      { ...full, boundaries: [{ ...full.boundaries[0], files: ['unknown.js'] }, full.boundaries[1]] },
      { ...noTerminal, boundaries: [{ ...noTerminal.boundaries[0], files: '' }, noTerminal.boundaries[1]] },
      { ...noTerminal, excludedModules: [] },
      { ...full, excludedModules: ['clipboard.text-image'] },
      { ...noTerminal, boundaries: [
        { ...noTerminal.boundaries[0], files: noTerminal.files }, noTerminal.boundaries[1],
      ] },
      { ...full, files: [] },
      { ...full, boundaries: [{ ...full.boundaries[0], files: [] }, full.boundaries[1]] },
      { ...missingClipboard, profile: 'controller' },
      { ...full, profile: 'agent' },
    ].map((manifest) => JSON.stringify(manifest)),
  ];
  for (const input of invalid) {
    await writeFile(path, input);
    await assert.rejects(runReporter({ ...config, frontendManifest: path }, options));
  }
  await writeFile(path, JSON.stringify(full));
  await assert.rejects(runReporter({
    ...config, frontendManifest: path, features: { profile: 'full', modules: { terminal: 'available' } },
  }, options), /Invalid reporter configuration/);
  await assert.rejects(runReporter({ ...config, frontendManifest: 'module-chunks.json' }, options),
    /Invalid reporter configuration/);
  if (process.getuid) {
    const target = path + '.target';
    await writeFile(target, JSON.stringify(full));
    await rm(path);
    await symlink(target, path);
    await assert.rejects(runReporter({ ...config, frontendManifest: path }, options), /Invalid frontend build manifest file/);
  }
  await assert.rejects(stat(config.state), { code: 'ENOENT' });
  await assert.rejects(stat(config.state + '.lock'), { code: 'ENOENT' });
});

test('invalid preflight probe settings leave state and lock untouched', async (t) => {
  const config = await fixture(t);
  const directory = dirname(config.state);
  const valid = { directory, requiredMiB: 1 };
  const invalid = [
    undefined, null, [], {}, { ...valid, extra: true },
    ...['relative', config.cert, join(directory, 'missing'), null].map((path) => ({ ...valid, directory: path })),
    ...[0, 1.5, 1048577, '1', NaN].map((requiredMiB) => ({ ...valid, requiredMiB })),
  ];
  for (const preflightProbe of invalid) {
    await assert.rejects(runReporter({ ...config, preflightProbe }, {
      once: true, init: true, send: assert.fail,
    }), /Invalid reporter preflightProbe configuration/);
  }
  await assert.rejects(stat(config.state), { code: 'ENOENT' });
  await assert.rejects(stat(config.state + '.lock'), { code: 'ENOENT' });
});

test('preflight probes use available blocks and emit only the platform fields', async () => {
  const config = { directory: '/local-volume', requiredMiB: 1 };
  const readSpace = async (path, options) => {
    assert.equal(path, config.directory);
    assert.deepEqual(options, { bigint: true });
    return { bavail: 256n, bsize: 4096n };
  };
  assert.deepEqual(await probePlatform('windows', config, { arch: 'x64', session: 'x11', readSpace }), {
    arch: 'x64', requiredMiB: 1, space: 'enough',
    install: 'unknown', service: 'unknown', tray: 'unknown', session: 'unknown',
  });
  assert.deepEqual(await probePlatform('macos', config, {
    arch: 'arm64', readSpace: async () => ({ bavail: 255n, bsize: 4096n, bfree: 256n }),
  }), { arch: 'arm64', requiredMiB: 1, space: 'insufficient', screen: 'unknown', input: 'unknown' });
  for (const [session, expected] of [['x11', 'x11'], ['wayland', 'wayland'], ['tty', 'unknown']]) {
    assert.deepEqual(await probePlatform('linux', config, {
      arch: 'riscv64', session, readSpace: async () => { throw new Error('unavailable'); },
    }), {
      arch: 'other', requiredMiB: 1, space: 'unknown',
      session: expected, capture: 'unknown', input: 'unknown',
    });
  }
});

test('preflight is refreshed per send and coexists with either optional evidence field', async (t) => {
  const config = await fixture(t);
  const directory = join(dirname(config.state), 'probe');
  await mkdir(directory);
  const preflightProbe = { directory, requiredMiB: 1048576 };
  const features = { profile: 'full', modules: { terminal: 'available' } };
  await runReporter({ ...config, preflightProbe, features }, {
    once: true, init: true,
    send: async (_url, _tls, body) => {
      assert.deepEqual(body.features, features);
      assert.equal(body.preflight.requiredMiB, 1048576);
      assert.ok(['enough', 'insufficient'].includes(body.preflight.space));
    },
  });

  const frontendManifest = join(dirname(config.state), 'module-chunks.json');
  await writeFile(frontendManifest, JSON.stringify(buildManifest('full')));
  const controller = new AbortController();
  const reports = [];
  await runReporter({ ...config, preflightProbe, frontendManifest }, {
    signal: controller.signal,
    wait: async () => rm(directory, { recursive: true }),
    send: async (_url, _tls, body) => {
      reports.push(body);
      if (reports.length === 2) controller.abort();
    },
    onError: (error) => { throw error; },
  });
  assert.equal(reports.length, 2);
  assert.ok(['enough', 'insufficient'].includes(reports[0].preflight.space));
  assert.deepEqual(reports[1].preflight, { ...reports[0].preflight, space: 'unknown' });
  for (const body of reports) {
    assert.deepEqual(body.frontendBuild, { profile: 'full', terminal: true, clipboard: true });
    assert.ok(!JSON.stringify(body).includes(directory));
  }
});

test('pre-canceled once fails without reserving a sequence', async (t) => {
  const config = await fixture(t);
  await assert.rejects(runReporter(config, {
    once: true, init: true, signal: AbortSignal.abort(), send: assert.fail,
  }), { name: 'AbortError' });
  await assert.rejects(stat(config.state), { code: 'ENOENT' });
});

for (const signal of ['SIGKILL', 'SIGTERM', 'SIGINT']) {
  test(`once interrupted by ${signal} cannot start a success chain and permits restart`,
    { skip: process.platform === 'win32', timeout: 10000 }, async (t) => {
      const config = await fixture(t);
      const path = config.state + '.config';
      await writeFile(path, JSON.stringify(config), { mode: 0o600 });
      // Hold the real CLI in sendReport without making a network connection.
      const preload = `
        import https from 'node:https';
        import { syncBuiltinESMExports } from 'node:module';
        import { EventEmitter } from 'node:events';
        https.request = (_, { signal }) => {
          const req = new EventEmitter();
          req.end = () => {
            const timer = setInterval(() => {}, 1000);
            signal.addEventListener('abort', () => {
              clearInterval(timer);
              req.emit('error', signal.reason);
            });
            process.send('sending');
          };
          return req;
        };
        syncBuiltinESMExports();
      `;
      const child = spawn(process.execPath, [
        '--import', 'data:text/javascript,' + encodeURIComponent(preload),
        join(import.meta.dirname, 'report.mjs'), path, '--once', '--init',
      ], { stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
      t.after(() => child.kill('SIGKILL'));
      const exited = once(child, 'exit');
      assert.equal((await Promise.race([once(child, 'message'), exited]))[0], 'sending');
      await assert.rejects(runReporter(config, { once: true, send: assert.fail }), /Reporter already running/);
      child.kill(signal);
      assert.deepEqual(await exited, signal === 'SIGKILL' ? [null, signal] : [1, null]);
      const lock = await stat(config.state + '.lock');
      assert.equal(lock.mode & 0o777, 0o600);
      await runReporter(config, { once: true, send: (_, __, body) => assert.equal(body.sequence, 2) });
      assert.equal((await stat(config.state + '.lock')).ino, lock.ino);
    });
}

test('unsafe lock files fail before initialization', { skip: !process.getuid }, async (t) => {
  const config = await fixture(t);
  const lock = config.state + '.lock';
  const empty = config.state + '.empty';
  await writeFile(empty, '', { mode: 0o600 });
  for (const prepare of [
    () => symlink(empty, lock),
    () => link(empty, lock),
    async () => { await writeFile(lock, ''); await chmod(lock, 0o644); },
  ]) {
    await prepare();
    await assert.rejects(runReporter(config, { once: true, init: true, send: assert.fail }), /Unsafe reporter lock/);
    await assert.rejects(stat(config.state), { code: 'ENOENT' });
    await rm(lock);
  }
});

test('HTTPS transport verifies TLS, supplies mTLS material and rejects non-200 responses', async () => {
  const url = new URL('https://127.0.0.1:9444/api/management/reports');
  const signal = new AbortController().signal;
  const body = { id: 'pc1' };
  const tls = { ca: Buffer.from('ca'), cert: Buffer.from('cert'), key: Buffer.from('key') };
  for (const statusCode of [200, 403]) {
    const pending = sendReport(url, tls, body, signal, (target, options, respond) => {
      assert.equal(target, url);
      assert.equal(options.method, 'POST');
      assert.equal(options.rejectUnauthorized, true);
      for (const [name, value] of Object.entries(tls)) assert.equal(options[name], value);
      const req = new EventEmitter();
      req.end = (payload) => {
        assert.equal(payload, JSON.stringify(body));
        assert.equal(options.headers['Content-Length'], Buffer.byteLength(payload));
        const response = new PassThrough();
        response.statusCode = statusCode;
        respond(response);
        response.end();
      };
      return req;
    });
    if (statusCode === 200) await pending;
    else await assert.rejects(pending, /HTTP 403/);
  }
});
