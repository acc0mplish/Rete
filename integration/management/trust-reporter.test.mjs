import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { chmod, link, readFile, rename, symlink, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { runReporter } from './report.mjs';
import { relayFixture } from './tests/relay-reporter-fixture.mjs';

const posix = { skip: process.platform === 'win32' || !process.getuid };
const observation = { organizationId: 'org-1', revision: 3, keyId: 'a1'.repeat(16) };

async function trustFixture(t) {
  const relay = await relayFixture(t);
  const path = join(relay.parent, 'org-trust-status.json');
  const { organizationId, revision } = observation;
  const configured = { ...relay.configured, trustSnapshot: { path, organizationId, revision } };
  const sample = (overrides) => {
    const { schemaVersion, id, generation, fingerprint, sampledAt } = relay.sample();
    return { schemaVersion, id, generation, fingerprint, sampledAt, ...observation, ...overrides };
  };
  const write = async (bytes) => {
    const temp = join(relay.parent, randomUUID());
    await writeFile(temp, bytes, { flag: 'wx', mode: 0o600 });
    await chmod(temp, 0o600);
    await rename(temp, path);
  };
  const publish = (overrides) => write(JSON.stringify(sample(overrides)));
  return { relay, path, configured, sample, write, publish };
}

test('trust snapshots are opt-in and send only the observation alongside relay signals', posix, async (t) => {
  const f = await trustFixture(t);
  const { relay } = f;
  const relayObservation = { pool: relay.pool, status: 'failed' };
  await relay.publish();
  await f.publish();
  await relay.report(1, relayObservation);
  await relay.report(2, relayObservation, {}, f.configured, { trustObservation: observation });
  await unlink(f.path);
  await relay.report(3, relayObservation, {}, f.configured);
});

test('trust snapshot age and size limits are exact', posix, async (t) => {
  const f = await trustFixture(t);
  const now = Date.now();
  t.mock.method(Date, 'now', () => now);
  let sequence = 1;
  for (const [age, size, valid] of [
    [0, 1024, true], [29_999, 1024, true], [30_000, 1024, false],
    [-1, 1024, false], [0, 1025, false],
  ]) {
    await f.write(JSON.stringify(f.sample({ sampledAt: now - age })).padEnd(size));
    await f.relay.report(sequence++, undefined, {}, f.configured,
      valid ? { trustObservation: observation } : {});
  }
});

test('trust snapshots with mismatched configuration, binding or invalid contents are omitted', posix, async (t) => {
  const f = await trustFixture(t);
  const now = Date.now();
  t.mock.method(Date, 'now', () => now);
  let sequence = 1;
  for (const fields of [
    { organizationId: 'org-2' }, { revision: 4 }, { id: 'other-pc' }, { generation: 4 },
    { fingerprint: 'f'.repeat(64) }, { fingerprint: undefined }, { schemaVersion: 2 },
    { revision: 0 }, { revision: Number.MAX_SAFE_INTEGER + 1 }, { keyId: 'A1'.repeat(16) },
    { keyId: undefined }, { sampledAt: 0 }, { sampledAt: now - 0.5 }, { extra: true },
  ]) {
    await f.publish(fields);
    await f.relay.report(sequence++, undefined, {}, f.configured);
  }
  const partial = JSON.stringify(f.sample()).slice(0, -1);
  for (const bytes of [
    '{', 'null', '[]', Buffer.from([0xc0, 0xaf]),
    partial + ',"revision":3}', partial + ',"rev\\u0069sion":3}',
  ]) {
    await f.write(bytes);
    await f.relay.report(sequence++, undefined, {}, f.configured);
  }
});

test('trust snapshot extensions are silently omitted and a clean snapshot recovers', posix, async (t) => {
  const f = await trustFixture(t);
  const { relay } = f;
  const now = Date.now();
  t.mock.method(Date, 'now', () => now);
  await relay.report(1);
  await relay.publish();

  const extensions = {
    sessionKey: 'synthetic-session-key-marker',
    screen: 'synthetic-screen-marker',
    fileBody: 'synthetic-file-body-marker',
  };
  const snapshots = [...Object.entries(extensions).map(([key, value]) => ({ [key]: value })), {}];
  const logs = ['log', 'info', 'debug', 'warn', 'error']
    .map((method) => t.mock.method(console, method, () => {}));
  const onError = t.mock.fn();
  const controller = new AbortController();
  const outbound = [];
  const committed = [];
  let cycle = 0;
  await f.publish(snapshots[cycle]);
  await runReporter(f.configured, {
    signal: controller.signal, onError,
    send: async (url, _tls, body) => {
      assert.equal(url.href, relay.config.endpoint);
      outbound.push(JSON.stringify(body));
      committed.push(await readFile(relay.config.state, 'utf8'));
    },
    wait: async () => {
      cycle++;
      if (cycle === snapshots.length) controller.abort();
      else await f.publish(snapshots[cycle]);
    },
  });

  const { id, generation, fingerprint } = f.sample();
  const base = {
    id, generation, version: relay.version, os: process.platform === 'darwin' ? 'macos' : 'linux',
    relayObservation: { pool: relay.pool, status: 'failed' },
  };
  for (const marker of Object.values(extensions)) {
    assert.equal(outbound.some((body) => body.includes(marker)), false);
    assert.equal(committed.some((state) => state.includes(marker)), false);
  }
  assert.deepEqual(outbound.map((body) => JSON.parse(body)), [
    { ...base, sequence: 2 },
    { ...base, sequence: 3 },
    { ...base, sequence: 4 },
    { ...base, sequence: 5, trustObservation: observation },
  ]);
  assert.deepEqual(committed.map((state) => JSON.parse(state)),
    [2, 3, 4, 5].map((sequence) => ({ id, generation, fingerprint, sequence })));
  assert.equal(onError.mock.callCount(), 0);
  for (const log of logs) assert.equal(log.mock.callCount(), 0);
});

test('unsafe POSIX trust snapshot paths preserve ordinary reports', posix, async (t) => {
  const f = await trustFixture(t);
  const report = (sequence) => f.relay.report(sequence, undefined, {}, f.configured);
  await f.publish();
  await chmod(f.path, 0o640);
  await report(1);
  await chmod(f.path, 0o600);
  const alternate = join(f.relay.directory, 'alternate');
  await link(f.path, alternate);
  await report(2);
  await unlink(f.path);
  await symlink(alternate, f.path);
  await report(3);
  await unlink(f.path);
  await f.publish();
  await chmod(f.relay.parent, 0o750);
  await report(4);
  await chmod(f.relay.parent, 0o700);
  await chmod(f.relay.ancestor, 0o770);
  await report(5);
  await chmod(f.relay.ancestor, 0o700);
  const moved = join(f.relay.directory, 'moved');
  await rename(f.relay.parent, moved);
  await symlink(moved, f.relay.parent);
  await report(6);
});

test('periodic reporter rereads trust snapshots for each report', posix, async (t) => {
  const f = await trustFixture(t);
  await f.relay.report(1);
  await f.publish();
  const controller = new AbortController();
  const next = { ...observation, keyId: 'b2'.repeat(16) };
  const bodies = [];
  await runReporter(f.configured, {
    signal: controller.signal, onError: assert.fail,
    send: async (_url, _tls, body) => {
      bodies.push(structuredClone(body));
      if (bodies.length === 3) controller.abort();
    },
    wait: async () => {
      if (bodies.length === 1) await f.publish(next);
      else await unlink(f.path);
    },
  });
  const { id, generation } = f.relay.config;
  const { version } = f.relay;
  const base = { id, generation, version, os: process.platform === 'darwin' ? 'macos' : 'linux' };
  assert.deepEqual(bodies, [
    { ...base, sequence: 2, trustObservation: observation },
    { ...base, sequence: 3, trustObservation: next },
    { ...base, sequence: 4 },
  ]);
});

test('watchOnce checks trust freshness both before and after waiting for a lease', posix, async (t) => {
  const f = await trustFixture(t);
  await f.relay.report(1);
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  for (const [index, [age, delay, valid]] of [
    [29_999, 0, true], [29_999, 1, false], [30_000, -1, false],
  ].entries()) {
    await f.publish({ sampledAt: now - age });
    await f.relay.publish({ sampledAt: now - 1 });
    const operationId = randomUUID();
    let offer;
    const result = await f.relay.report(index + 2, { pool: f.relay.pool, status: 'failed' }, {
      watchOnce: true,
      lease: async (_url, _tls, body) => {
        if (body.action === 'claim') {
          now += delay;
          offer = { operationId, attempt: 1, expiresAt: new Date(now + 30_000).toISOString() };
          return { state: 'leased', ...offer };
        }
        assert.equal(body.action, 'start');
        assert.equal(body.operationId, operationId);
        return { state: 'started', ...offer };
      },
    }, f.configured, valid ? { trustObservation: observation } : {});
    assert.deepEqual(result, { state: 'accepted' });
  }
});
