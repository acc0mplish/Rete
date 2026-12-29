import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { chmod, link, readFile, rename, symlink, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { runReporter } from './report.mjs';
import { relayFixture } from './tests/relay-reporter-fixture.mjs';

const posix = { skip: process.platform === 'win32' || !process.getuid };

test('relay reporting is opt-in and includes only pool and status', posix, async (t) => {
  const f = await relayFixture(t);
  await f.publish();
  await f.report(1, undefined, {}, f.config);
  await f.report(2, { pool: f.pool, status: 'failed' });
  await f.publish({ status: 'ok' });
  await f.report(3, { pool: f.pool, status: 'ok' });
  await unlink(f.path);
  await f.report(4);
});

test('bad relay configuration fails before state is created or advanced', async (t) => {
  const f = await relayFixture(t);
  const { path, pool } = f;
  const reject = (relaySnapshot, init) => assert.rejects(
    runReporter({ ...f.config, relaySnapshot }, { once: true, init, send: assert.fail }),
    { message: 'Invalid reporter configuration' },
  );
  await reject(null, true);
  await assert.rejects(readFile(f.config.state), { code: 'ENOENT' });
  await f.report(1, undefined, {}, f.config);
  const state = await readFile(f.config.state);
  for (const source of [
    { path }, { path, pool, address: '203.0.113.27' }, [path, pool],
    { path: 'relay-status.json', pool }, { path: f.config.state, pool },
    { path, pool: 0 }, { path, pool: 65_536 }, { path, pool: 1.5 }, { path, pool: '20' },
  ]) {
    await reject(source, false);
    assert.deepEqual(await readFile(f.config.state), state);
  }
  if (posix.skip) await reject({ path, pool }, false);
});

test('invalid relay samples are omitted while ordinary reports advance', posix, async (t) => {
  const f = await relayFixture(t);
  let sequence = 1;
  await f.report(sequence++);
  for (const fields of [
    { schemaVersion: 2 }, { id: 'other-pc' }, { generation: 4 }, { pool: f.pool + 1 },
    { fingerprint: undefined }, { fingerprint: 'f'.repeat(64) },
    { fingerprint: f.sample().fingerprint.toUpperCase() },
    { status: 'unknown' }, { status: undefined }, { address: '203.0.113.27' },
    { sampledAt: 0 }, { sampledAt: -1 }, { sampledAt: 1.5 },
    { sampledAt: Number.MAX_SAFE_INTEGER + 1 },
  ]) {
    await f.publish(fields);
    await f.report(sequence++);
  }
  const failed = JSON.stringify(f.sample()).slice(0, -1);
  for (const malformed of [
    '{', 'null', '[]', Buffer.from([0xc0, 0xaf]),
    failed + ',"status":"ok"}',
    failed + ',"st\\u0061tus":"ok"}',
  ]) {
    await f.write(malformed);
    await f.report(sequence++);
  }
});

test('relay size, age and pool bounds are exact', posix, async (t) => {
  const f = await relayFixture(t);
  const now = Date.now();
  t.mock.method(Date, 'now', () => now);
  let sequence = 1;
  for (const [age, size, pool, allowed] of [
    [0, 1024, 1, true], [29_999, 1024, 65_535, true],
    [-1, 1024, f.pool, false], [30_000, 1024, f.pool, false], [0, 1025, f.pool, false],
  ]) {
    const settings = { ...f.config, relaySnapshot: { path: f.path, pool } };
    await f.write(JSON.stringify(f.sample({ pool, sampledAt: now - age })).padEnd(size));
    await f.report(sequence++, allowed ? { pool, status: 'failed' } : undefined, {}, settings);
  }
});

test('unsafe snapshot file and directory paths fall back to ordinary reporting', posix, async (t) => {
  const f = await relayFixture(t);
  await f.publish();
  await chmod(f.path, 0o640);
  await f.report(1);
  await chmod(f.path, 0o600);
  const alternate = join(f.directory, 'alternate');
  await link(f.path, alternate);
  await f.report(2);
  await unlink(f.path);
  await symlink(alternate, f.path);
  await f.report(3);
  await unlink(f.path);
  await f.publish();
  await chmod(f.parent, 0o750);
  await f.report(4);
  await chmod(f.parent, 0o700);
  await chmod(f.ancestor, 0o770);
  await f.report(5);
  await chmod(f.ancestor, 0o700);
  const moved = join(f.directory, 'moved');
  await rename(f.parent, moved);
  await symlink(moved, f.parent);
  await f.report(6);
  await f.report(7, { pool: f.pool, status: 'failed' }, {}, {
    ...f.config, relaySnapshot: { path: join(moved, 'relay-status.json'), pool: f.pool },
  });
});

test('periodic reporter reads a new relay sample every cycle', posix, async (t) => {
  const f = await relayFixture(t);
  await f.report(1, undefined, {}, f.config);
  await f.publish();
  const controller = new AbortController();
  const bodies = [];
  await runReporter(f.configured, {
    signal: controller.signal, onError: assert.fail,
    send: async (_url, _tls, body) => {
      bodies.push(structuredClone(body));
      assert.ok(bodies.length <= 3);
      if (bodies.length === 3) controller.abort();
    },
    wait: async () => {
      if (bodies.length === 1) await f.publish({ status: 'ok' });
      else await unlink(f.path);
    },
  });
  const { id, generation } = f.config;
  const base = { id, generation, version: f.version, os: process.platform === 'darwin' ? 'macos' : 'linux' };
  assert.deepEqual(bodies, [
    { ...base, sequence: 2, relayObservation: { pool: f.pool, status: 'failed' } },
    { ...base, sequence: 3, relayObservation: { pool: f.pool, status: 'ok' } },
    { ...base, sequence: 4 },
  ]);
  assert.equal(JSON.parse(await readFile(f.config.state, 'utf8')).sequence, 4);
});

test('watchOnce rechecks relay freshness after lease wait', posix, async (t) => {
  const f = await relayFixture(t);
  await f.report(1, undefined, {}, f.config);
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  for (const [index, delay] of [0, 30_000].entries()) {
    await f.publish();
    const operationId = randomUUID();
    let offer;
    let claim;
    const actions = [];
    const result = await f.report(index + 2, delay ? undefined : { pool: f.pool, status: 'failed' }, {
      watchOnce: true,
      lease: async (_url, _tls, body) => {
        actions.push(body.action);
        if (body.action === 'claim') {
          const { id, generation } = f.config;
          assert.deepEqual(body, { id, generation, sequence: index + 2, action: 'claim', requestId: body.requestId });
          claim = { ...body };
          now += delay;
          offer = { operationId, attempt: 1, expiresAt: new Date(now + 30_000).toISOString() };
          return { state: 'leased', ...offer };
        }
        assert.deepEqual(body, { ...claim, action: 'start', operationId, attempt: 1 });
        return { state: 'started', ...offer };
      },
    });
    assert.deepEqual(actions, ['claim', 'start']);
    assert.deepEqual(result, { state: 'accepted' });
  }
});

test('macOS host stream preserves features alongside relay observation', {
  skip: process.platform !== 'darwin',
}, async (t) => {
  const f = await relayFixture(t);
  await f.report(1, undefined, {}, f.config);
  await f.publish();
  const controller = new AbortController();
  const { id, generation } = f.config;
  const features = { profile: 'full', modules: { 'core.host': 'available' } };
  const hostStream = new PassThrough();
  t.after(() => hostStream.destroy());
  hostStream.write(JSON.stringify({
    sampledAt: Date.now(),
    snapshot: { schemaVersion: 1, id, generation, os: 'macos', version: f.version, features },
  }) + '\n');
  await f.report(2, { pool: f.pool, status: 'failed' }, {
    once: false, signal: controller.signal, hostStream, wait: async () => controller.abort(),
  }, f.configured, { features });
});
