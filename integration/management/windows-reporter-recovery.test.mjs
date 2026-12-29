import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { openWindowsReporterState, runWindowsReporter } from './windows-reporter.mjs';

async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), 'rete-windows-recovery-'));
  const path = join(directory, 'reporter.sqlite');
  const connections = new Set();
  t.after(async () => {
    for (const connection of connections) connection.close();
    await rm(directory, { recursive: true, force: true });
  });
  const open = () => {
    const state = openWindowsReporterState(path);
    connections.add(state);
    return state;
  };
  const close = state => {
    state.close();
    connections.delete(state);
  };
  const binding = {
    installation: randomUUID(), organizationId: 'synthetic-org',
    id: 'synthetic-device', generation: 1, scope: 'user',
  };
  const candidate = role => ({ role, instance: randomUUID() });
  return { binding, open, close, candidate };
}

function report(ownership, binding, revision, candidate, operationId, sequence, send) {
  const expiresAt = new Date(Date.now() + 40_000).toISOString();
  return runWindowsReporter({
    ownership, binding, revision, candidate,
    url: new URL('https://127.0.0.1/api/management/reports'), tls: {},
    body: { id: binding.id, generation: binding.generation, os: 'windows',
      version: '0.0.0-synthetic', sequence },
    signal: new AbortController().signal,
    async lease(_url, _tls, request) {
      return { state: request.action === 'claim' ? 'leased' : 'started', operationId, attempt: 1, expiresAt };
    },
    persistSequence() {},
    send,
  });
}

test('restart recovers abandoned run and keeps committed result after reopening', async t => {
  const { binding, open, close, candidate } = await fixture(t);
  const old = open();
  const firstTray = candidate('tray');
  const initial = old.setOwner(binding, null, firstTray);
  assert.ok(old.begin(binding, initial, firstTray));
  close(old);

  const restarted = open();
  const peer = open();
  const tray = candidate('tray');
  assert.equal(peer.revision(binding.installation), initial);
  const revision = restarted.setOwner(binding, initial, tray);
  assert.ok(revision);
  assert.equal(peer.setOwner(binding, initial, firstTray), null);
  const operation = randomUUID();
  assert.deepEqual(await report(peer, binding, initial, firstTray, operation, 1, assert.fail),
    { state: 'standby' });
  let sends = 0;
  assert.deepEqual(await report(restarted, binding, revision, tray, operation, 2, () => { sends++; }),
    { state: 'accepted' });
  assert.equal(sends, 1);
  close(restarted);
  close(peer);

  const reopened = open();
  const finalTray = candidate('tray');
  const finalRevision = reopened.setOwner(binding, revision, finalTray);
  assert.ok(finalRevision);
  assert.deepEqual(await report(reopened, binding, finalRevision, finalTray, operation, 3, assert.fail),
    { state: 'duplicate' });
});

test('logoff and role change fence late acknowledgement and stale release', async t => {
  const { binding, open, candidate } = await fixture(t);
  const a = open();
  const b = open();
  const tray = candidate('tray');
  const initial = a.setOwner(binding, null, tray);
  const entered = Promise.withResolvers();
  const delayed = Promise.withResolvers();
  const operation = randomUUID();
  const oldReport = report(a, binding, initial, tray, operation, 1, async () => {
    entered.resolve();
    await delayed.promise;
  });
  try {
    await Promise.race([entered.promise, oldReport.then(() => assert.fail('Send did not start'))]);
    const loggedOff = b.setOwner(binding, initial, null);
    assert.ok(loggedOff);
    assert.deepEqual(await report(a, binding, initial, tray, operation, 2, assert.fail),
      { state: 'standby' });

    const system = { ...binding, scope: 'system', generation: 2 };
    const service = candidate('service');
    const revision = b.setOwner(system, loggedOff, service);
    assert.ok(revision);
    assert.equal(b.setOwner(binding, initial, tray), null);
    assert.deepEqual(await report(b, system, revision, service, operation, 1, async () => {
      delayed.resolve();
      assert.deepEqual(await oldReport, { state: 'superseded' });
      assert.deepEqual(await report(a, system, revision, service, operation, 2, assert.fail),
        { state: 'standby' });
    }), { state: 'accepted' });

    const relogged = b.setOwner(binding, revision, tray);
    assert.ok(relogged);
    let sends = 0;
    assert.deepEqual(await report(b, binding, relogged, tray, operation, 3, () => { sends++; }),
      { state: 'accepted' });
    assert.equal(sends, 1);
  } finally {
    delayed.resolve();
    await oldReport;
  }
});

test('two connections can only finalize once for the same operation and binding', async t => {
  const { binding, open, candidate } = await fixture(t);
  const a = open();
  const b = open();
  const tray = candidate('tray');
  const firstRevision = a.setOwner(binding, null, tray);
  const first = a.begin(binding, firstRevision, tray);
  const nextTray = candidate('tray');
  const revision = b.setOwner(binding, firstRevision, nextTray);
  const next = b.begin(binding, revision, nextTray);
  const operation = randomUUID();
  assert.equal(first.complete(operation, 1), false);
  assert.equal(next.complete(operation, 2), true);
  assert.equal(next.complete(operation, 3), false);
  first.release();
  assert.equal(next.current(), true);
  next.release();
  const later = a.begin(binding, revision, nextTray);
  assert.equal(later.hasResult(operation), true);
  assert.equal(later.complete(operation, 4), false);
  later.release();
});
