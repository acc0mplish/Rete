import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { openWindowsReporterState, runWindowsReporter } from './windows-reporter.mjs';

async function fixture(t, scope = 'system') {
  const dir = await mkdtemp(join(tmpdir(), 'rete-windows-reporter-'));
  const path = join(dir, 'reporter.sqlite');
  const connections = new Set();
  t.after(async () => {
    for (const connection of connections) connection.close();
    await rm(dir, { force: true, recursive: true });
  });
  const open = () => {
    const connection = openWindowsReporterState(path);
    connections.add(connection);
    return connection;
  };
  const close = connection => {
    connection.close();
    connections.delete(connection);
  };
  const binding = {
    installation: randomUUID(), organizationId: 'synthetic-org', id: 'synthetic-device',
    generation: 1, scope,
  };
  const candidate = role => ({ role, instance: randomUUID() });
  return { path, open, close, binding, candidate };
}

function watch(binding, operationId = randomUUID(), sequence = 1) {
  const calls = [];
  const url = new URL('https://127.0.0.1/api/management/reports');
  const tls = {};
  const { id, generation } = binding;
  const body = { id, generation, os: 'windows', version: '0.0.0-synthetic', sequence };
  let claim;
  let expiresAt;
  return {
    calls, operationId,
    options: {
      binding, body, url, tls, signal: new AbortController().signal,
      async lease(target, credentials, request) {
        assert.equal(target, url);
        assert.equal(credentials, tls);
        assert.equal(request.id, id);
        assert.equal(request.generation, generation);
        assert.equal(request.sequence, sequence);
        calls.push(request.action);
        if (request.action === 'claim') {
          assert.equal(claim, undefined);
          claim = request.requestId;
          expiresAt = new Date(Date.now() + 40_000).toISOString();
          return { state: 'leased', operationId, attempt: 1, expiresAt };
        }
        assert.equal(request.action, 'start');
        assert.equal(request.requestId, claim);
        assert.equal(request.operationId, operationId);
        assert.equal(request.attempt, 1);
        return { state: 'started', operationId, attempt: 1, expiresAt };
      },
      persistSequence() { calls.push('persist'); },
      async send(target, credentials, payload, deadline) {
        assert.equal(target, url);
        assert.equal(credentials, tls);
        assert.deepEqual(payload, body);
        deadline.throwIfAborted();
        calls.push('send');
      },
    },
  };
}

function run(ownership, revision, candidate, options) {
  return runWindowsReporter({ ...options, ownership, revision, candidate });
}

test('system service wins and independent connection cannot claim its active run', async t => {
  const { open, binding, candidate } = await fixture(t);
  const a = open();
  const b = open();
  const tray = candidate('tray');
  const service = candidate('service');
  assert.equal(b.setOwner(binding, null, tray), null);
  const revision = a.setOwner(binding, null, service);
  assert.ok(revision);
  assert.equal(b.setOwner(binding, null, candidate('service')), null);

  const first = watch(binding);
  const blocked = watch(binding, first.operationId);
  const send = first.options.send;
  first.options.send = async (...args) => {
    assert.deepEqual(await run(b, revision, service, blocked.options), { state: 'standby' });
    assert.deepEqual(await run(b, revision, tray, blocked.options), { state: 'standby' });
    await send(...args);
  };

  assert.deepEqual(await run(a, revision, service, first.options), { state: 'accepted' });
  assert.deepEqual(first.calls, ['claim', 'persist', 'start', 'send']);
  assert.deepEqual(blocked.calls, []);
  assert.deepEqual(await run(b, revision, service, blocked.options), { state: 'duplicate' });
  assert.deepEqual(blocked.calls, ['claim']);
});

test('binding mismatch stops callbacks and idle lease skips report', async t => {
  const { open, binding, candidate } = await fixture(t, 'user');
  const state = open();
  assert.equal(state.setOwner(binding, null, candidate('service')), null);
  const tray = candidate('tray');
  const revision = state.setOwner(binding, null, tray);
  assert.ok(revision);
  const synthetic = watch(binding);
  const { options } = synthetic;

  assert.deepEqual(await run(state, revision, tray, {
    ...options, binding: { ...binding, organizationId: 'another-org' },
  }), { state: 'standby' });
  await assert.rejects(run(state, revision, tray, {
    ...options, body: { ...options.body, generation: 2 },
  }), /Invalid Windows reporter callbacks or report binding/);
  assert.deepEqual(synthetic.calls, []);
  assert.deepEqual(await run(state, revision, tray, {
    ...options, lease: async () => ({ state: 'idle' }),
  }), { state: 'idle' });
});
