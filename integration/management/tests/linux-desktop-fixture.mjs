import assert from 'node:assert/strict';
import { randomUUID, X509Certificate } from 'node:crypto';
import { chmod, lstat, mkdir, readFile, rename, statfs, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { rootCertificates } from 'node:tls';
import { runReporter } from '../report.mjs';
import { relayFixture } from './relay-reporter-fixture.mjs';

export const available = { profile: 'full', modules: { 'core.host': 'available' } };
export const permission = { profile: 'full', modules: { 'core.host': 'permission-required' } };

export async function linuxDesktopFixture(t, { socket = true, os = 'linux' } = {}) {
  const relay = await relayFixture(t);
  const { directory, config } = relay;
  const ancestor = join(directory, 'desktop');
  const parent = join(ancestor, 'samples');
  await mkdir(ancestor, { mode: 0o700 });
  await mkdir(parent, { mode: 0o700 });
  const path = join(parent, 'linux-desktop.json');
  const manifest = join(directory, 'desktop-build.json');
  const build = {
    schemaVersion: 1, os, profile: 'full', version: '87.0.1',
    terminalExcluded: false, microphoneExcluded: false,
  };
  const writeBuild = (fields = {}) => writeFile(manifest, JSON.stringify({ ...build, ...fields }));
  await writeBuild();
  const fingerprint = new X509Certificate(rootCertificates[0]).fingerprint256.replaceAll(':', '').toLowerCase();
  const binding = { id: config.id, generation: config.generation, fingerprint };
  const base = {
    ...config, desktopManifest: manifest, preflightProbe: { directory, requiredMiB: 1 },
  };
  const settings = { ...base, linuxDesktopSnapshot: path };
  const sessionId = 'private-fixture-session_7';
  const runtime = join(directory, 'run');
  const display = join(runtime, 'wayland-0');
  const statKey = async (target) => {
    const { dev, ino, ctimeNs } = await lstat(target, { bigint: true });
    return `${dev}:${ino}:${ctimeNs}`;
  };
  const listen = async (target) => {
    const server = createServer((connection) => {
      connection.destroy();
      assert.fail('Reporter connected to the display socket');
    });
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(target, resolve);
    });
    t.after(() => new Promise((resolve) => server.close(resolve)));
    return statKey(target);
  };
  let displayKey;
  if (socket) {
    await mkdir(runtime, { mode: 0o700 });
    displayKey = await listen(display);
  }
  const environment = {
    XDG_SESSION_TYPE: 'wayland', XDG_SESSION_ID: sessionId,
    XDG_RUNTIME_DIR: runtime, WAYLAND_DISPLAY: 'wayland-0', DISPLAY: undefined,
  };
  const setEnvironment = (values) => {
    for (const [key, value] of Object.entries(values)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  };
  const saved = Object.fromEntries(Object.keys(environment).map((key) => [key, process.env[key]]));
  t.after(() => setEnvironment(saved));
  const env = (overrides) => setEnvironment({ ...environment, ...overrides });
  env();

  const sample = (overrides) => ({
    schemaVersion: 1, ...binding, version: build.version, profile: 'full', sampledAt: Date.now(),
    session: 'wayland', capturePath: 'wlr', capture: 'available', input: 'available',
    sessionId, displayKey, ...overrides,
  });
  const write = async (bytes) => {
    const temp = join(parent, randomUUID());
    await writeFile(temp, bytes, { flag: 'wx', mode: 0o600 });
    await chmod(temp, 0o600);
    await rename(temp, path);
  };
  const publish = (overrides) => write(JSON.stringify(sample(overrides)));
  const readState = () => readFile(config.state);
  let sequence = 0;
  const report = async ({ evidence, features, observation, configured = settings } = {}) => {
    const { bavail, bsize } = await statfs(directory, { bigint: true });
    const session = ['wayland', 'x11'].includes(process.env.XDG_SESSION_TYPE)
      ? process.env.XDG_SESSION_TYPE : 'unknown';
    const expected = {
      id: binding.id, generation: binding.generation, sequence: ++sequence, os, version: build.version,
      preflight: {
        arch: ['x64', 'arm64'].includes(process.arch) ? process.arch : 'other',
        requiredMiB: 1, space: bavail * bsize >= 1048576n ? 'enough' : 'insufficient',
        session, capture: 'unknown', input: 'unknown', ...evidence,
      },
      ...(features ? { features } : { desktopBuild: build }),
      ...(observation ? { relayObservation: observation } : {}),
    };
    const bodies = [];
    await runReporter(configured, {
      once: true, init: sequence === 1, onError: assert.fail,
      send: (url, _tls, body) => {
        assert.equal(url.href, config.endpoint);
        bodies.push(structuredClone(body));
      },
    });
    assert.deepEqual(bodies, [expected]);
    assert.deepEqual(JSON.parse(await readState()), { ...binding, sequence });
  };
  const reject = async (configured = settings, options = {}, error = Error) => {
    await assert.rejects(runReporter(configured, {
      once: true, init: sequence === 0, ...options,
      send: assert.fail, lease: assert.fail, wait: assert.fail, onError: assert.fail,
    }), (failure) => {
      assert.ok(failure instanceof error && !(failure instanceof assert.AssertionError), String(failure));
      return true;
    });
  };
  return {
    relay, config, base, settings, ancestor, parent, path, manifest, display, runtime,
    env, sample, write, publish, writeBuild, readState, report, reject, listen, statKey,
  };
}

export const invalidSamples = [
  { schemaVersion: 2 }, { id: 'other-installation' }, { generation: 4 },
  { fingerprint: '0'.repeat(64) }, { version: '87.0.2' }, { profile: 'agent' },
  { sampledAt: 0 }, { sampledAt: 1.5 }, { session: 'x11' },
  { sessionId: 'previous-login' }, { sessionId: undefined }, { displayKey: undefined },
  { displayKey: '0:0:0' }, { capturePath: 'x11' }, { capturePath: 'automatic' },
  { capture: 'approval-required' }, { input: 'approval-required' },
  { capture: 'unsupported' }, { input: undefined }, { secret: 'never-report' },
];
