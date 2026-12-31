import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { openWindowsReporterState, runWindowsReporter } from './windows-reporter.mjs';

async function fixture(t, scope = 'system') {
  const dir = await mkdtemp(join(tmpdir(), 'rete-windows-reporter-'));
  const path = join(dir, 'reporter.sqlite');
  let ownership;
  t.after(async () => {
    try {
      ownership?.close();
    } finally {
      await rm(dir, { force: true, recursive: true });
    }
  });
  ownership = openWindowsReporterState(path);
  const binding = {
    installation: randomUUID(), organizationId: 'synthetic-org', id: 'synthetic-device',
    generation: 1, scope,
  };
  const candidate = role => ({ role, instance: randomUUID() });
  return { path, ownership, binding, candidate };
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
      async lease(target, credentials, request, deadline) {
        deadline.throwIfAborted();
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

function receiptSequences(path, installation, operationId) {
  const reader = new DatabaseSync(path, { readOnly: true });
  try {
    return reader.prepare(`
      SELECT sequence FROM windows_reporter_result
      WHERE installation = ? AND operation = ?
      ORDER BY sequence
    `).all(installation, operationId).map(row => row.sequence);
  } finally {
    reader.close();
  }
}

for (const [from, to] of [['user', 'system'], ['system', 'user']]) {
  test(`completed operation stays duplicate across Windows reporter scope change ${from} to ${to}`, async t => {
    const { path, ownership, binding, candidate } = await fixture(t, from);
    const firstOwner = candidate(from === 'user' ? 'tray' : 'service');
    const firstRevision = ownership.setOwner(binding, null, firstOwner);
    assert.ok(firstRevision);

    const first = watch(binding);
    assert.deepEqual(await run(ownership, firstRevision, firstOwner, first.options), { state: 'accepted' });
    const acceptedCalls = ['claim', 'persist', 'start', 'send'];
    assert.deepEqual(first.calls, acceptedCalls);
    const firstReceipt = () => receiptSequences(path, binding.installation, first.operationId);
    assert.deepEqual(firstReceipt(), [1]);

    const nextBinding = { ...binding, scope: to };
    const nextOwner = candidate(to === 'user' ? 'tray' : 'service');
    assert.equal(ownership.setOwner(nextBinding, firstRevision, firstOwner), null);
    const nextRevision = ownership.setOwner(nextBinding, firstRevision, nextOwner);
    assert.ok(nextRevision);

    const stale = watch(binding, first.operationId, 2);
    assert.deepEqual(await run(ownership, firstRevision, firstOwner, stale.options), { state: 'standby' });
    assert.deepEqual(stale.calls, []);

    const blocked = watch(nextBinding, first.operationId, 2);
    assert.deepEqual(await run(ownership, nextRevision, firstOwner, blocked.options), { state: 'standby' });
    await assert.rejects(run(ownership, nextRevision, nextOwner, {
      ...blocked.options, body: { ...blocked.options.body, generation: binding.generation + 1 },
    }), /Invalid Windows reporter callbacks or report binding/);
    assert.deepEqual(blocked.calls, []);

    const aborted = watch(nextBinding, first.operationId, 2);
    const controller = new AbortController();
    const reason = new Error('Synthetic cancellation after claim');
    await assert.rejects(run(ownership, nextRevision, nextOwner, {
      ...aborted.options, signal: controller.signal,
      async lease(...args) {
        const reply = await aborted.options.lease(...args);
        controller.abort(reason);
        return reply;
      },
    }), error => error === reason);
    assert.deepEqual(aborted.calls, ['claim']);
    assert.deepEqual(firstReceipt(), [1]);

    const retry = watch(nextBinding, first.operationId, 2);
    const retryOutcome = await run(ownership, nextRevision, nextOwner, retry.options);
    const receiptsAfterRetry = firstReceipt();

    const fresh = watch(nextBinding, randomUUID(), 3);
    assert.deepEqual(await run(ownership, nextRevision, nextOwner, fresh.options), { state: 'accepted' });
    assert.deepEqual(fresh.calls, acceptedCalls);
    assert.deepEqual(receiptSequences(path, binding.installation, fresh.operationId), [3]);

    assert.deepEqual({
      outcome: retryOutcome,
      callbacks: retry.calls,
      reportAttempts: retry.calls.filter(call => call === 'send').length,
      receipts: receiptsAfterRetry,
    }, {
      outcome: { state: 'duplicate' },
      callbacks: ['claim'],
      reportAttempts: 0,
      receipts: [1],
    });
  });
}
