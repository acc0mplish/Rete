import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { openWindowsReporterState } from './windows-reporter.mjs';

function fixture(t, scope) {
  const directory = mkdtempSync(join(tmpdir(), 'rete-reporter-scope-switch-'));
  const path = join(directory, 'reporter.sqlite');
  const handles = new Set();
  const close = handle => {
    handle.close();
    handles.delete(handle);
  };
  t.after(() => {
    for (const handle of handles) close(handle);
    rmSync(directory, { recursive: true, force: true });
  });
  return {
    binding: {
      installation: randomUUID(), organizationId: 'synthetic-org',
      id: 'synthetic-device', generation: 7, scope,
    },
    operation: randomUUID(),
    open() {
      const handle = openWindowsReporterState(path);
      handles.add(handle);
      return handle;
    },
    close,
    sequences({ installation, organizationId, id, generation }, operation) {
      const reader = new DatabaseSync(path, { readOnly: true });
      try {
        return reader.prepare(`
          SELECT sequence FROM windows_reporter_result
          WHERE installation = ? AND binding IN (?, ?) AND operation = ?
          ORDER BY sequence
        `).all(installation, JSON.stringify([organizationId, id, generation, 'system']),
          JSON.stringify([organizationId, id, generation, 'user']), operation)
          .map(row => row.sequence);
      } finally {
        reader.close();
      }
    },
  };
}

function assign(handle, binding, expectedRevision) {
  const candidate = {
    role: binding.scope === 'system' ? 'service' : 'tray', instance: randomUUID(),
  };
  const revision = handle.setOwner(binding, expectedRevision, candidate);
  assert.ok(revision);
  return { revision, candidate };
}

function seed(state, handle) {
  const { binding, operation } = state;
  const { revision, candidate } = assign(handle, binding, null);
  const run = handle.begin(binding, revision, candidate);
  assert.ok(run);
  assert.equal(run.complete(operation, 11), true);
  return { revision, candidate, run };
}

for (const [from, to] of [['system', 'user'], ['user', 'system']]) {
  test(`${from} to ${to} finds the same result through both APIs after reopen`, t => {
    const state = fixture(t, from);
    const first = state.open();
    const initial = seed(state, first);
    state.close(first);

    const reopened = state.open();
    const peer = state.open();
    assert.equal(reopened.revision(state.binding.installation), initial.revision);
    const switched = { ...state.binding, scope: to };
    const { revision, candidate } = assign(reopened, switched, initial.revision);
    assert.equal(peer.begin(state.binding, initial.revision, initial.candidate), null);
    const run = peer.begin(switched, revision, candidate);
    assert.ok(run);
    assert.equal(run.reservation.hasResult(state.operation), true);
    assert.equal(run.hasResult(state.operation), run.reservation.hasResult(state.operation));
  });

  test(`${from} to ${to} rejects direct duplicate completion after competing admissions`, async t => {
    const state = fixture(t, from);
    const first = state.open();
    const peer = state.open();
    const initial = seed(state, first);
    const switched = { ...state.binding, scope: to };
    const { revision, candidate } = assign(peer, switched, initial.revision);
    const lateOperation = randomUUID();
    assert.equal(initial.run.current(), false);
    assert.equal(initial.run.complete(lateOperation, 12), false);

    // Both live handles attempt admission for the same owner revision.
    const runs = await Promise.all([first, peer].map(async handle => {
      await Promise.resolve();
      return handle.begin(switched, revision, candidate);
    }));
    const admitted = runs.filter(Boolean);
    assert.equal(admitted.length, 1);
    assert.equal(admitted[0].current(), true);
    const duplicateAccepted = admitted[0].complete(state.operation, 13);
    state.close(first);
    state.close(peer);

    const reopened = state.open();
    assert.equal(reopened.revision(switched.installation), revision);
    assert.deepEqual({
      duplicateAccepted,
      sequences: state.sequences(switched, state.operation),
      lateSequences: state.sequences(switched, lateOperation),
    }, { duplicateAccepted: false, sequences: [11], lateSequences: [] });
  });
}

for (const [name, change] of [
  ['new generation', binding => ({ generation: binding.generation + 1 })],
  ['other installation', () => ({ installation: randomUUID() })],
  ['other device', () => ({ id: 'other-device' })],
  ['other organization', () => ({ organizationId: 'other-org' })],
]) {
  test(`${name} can independently complete the same operation`, t => {
    const state = fixture(t, 'system');
    const first = state.open();
    seed(state, first);
    state.close(first);

    const reopened = state.open();
    const binding = { ...state.binding, ...change(state.binding) };
    const { revision, candidate } = assign(reopened, binding, reopened.revision(binding.installation));
    const run = reopened.begin(binding, revision, candidate);
    assert.ok(run);
    assert.equal(run.hasResult(state.operation), false);
    assert.equal(run.reservation.hasResult(state.operation), false);
    assert.equal(run.complete(state.operation, 1), true);
    assert.equal(run.hasResult(state.operation), true);
    assert.equal(run.reservation.hasResult(state.operation), true);
    assert.deepEqual(state.sequences(state.binding, state.operation), [11]);
    assert.deepEqual(state.sequences(binding, state.operation), [1]);
  });
}

test('stale service start is fenced across tray scope switch and reopen', t => {
  const state = fixture(t, 'system');
  const serviceHandle = state.open();
  const trayHandle = state.open();
  const serviceOwner = assign(serviceHandle, state.binding, null);
  const stale = serviceHandle.begin(state.binding, serviceOwner.revision, serviceOwner.candidate);
  assert.ok(stale);

  const trayBinding = { ...state.binding, scope: 'user' };
  const trayOwner = assign(trayHandle, trayBinding, serviceOwner.revision);
  const trayRun = trayHandle.begin(trayBinding, trayOwner.revision, trayOwner.candidate);
  assert.ok(trayRun);
  assert.equal(stale.current(), false);
  assert.equal(stale.complete(state.operation, 11), false);
  stale.release();
  assert.equal(trayRun.current(), true);
  assert.equal(trayRun.complete(state.operation, 12), true);
  assert.deepEqual(state.sequences(state.binding, state.operation), [12]);

  state.close(serviceHandle);
  state.close(trayHandle);

  const reopened = state.open();
  const systemOwner = assign(reopened, state.binding, trayOwner.revision);
  const duplicate = reopened.begin(state.binding, systemOwner.revision, systemOwner.candidate);
  assert.ok(duplicate);
  assert.equal(duplicate.complete(state.operation, 13), false);
  assert.deepEqual(state.sequences(state.binding, state.operation), [12]);

  const nextGeneration = { ...state.binding, generation: state.binding.generation + 1 };
  const generationOwner = assign(reopened, nextGeneration, systemOwner.revision);
  const generationRun = reopened.begin(
    nextGeneration, generationOwner.revision, generationOwner.candidate,
  );
  assert.ok(generationRun);
  assert.equal(generationRun.hasResult(state.operation), false);
  assert.equal(generationRun.complete(state.operation, 1), true);

  const otherInstallation = { ...state.binding, installation: randomUUID() };
  const installationOwner = assign(reopened, otherInstallation, null);
  const installationRun = reopened.begin(
    otherInstallation, installationOwner.revision, installationOwner.candidate,
  );
  assert.ok(installationRun);
  assert.equal(installationRun.hasResult(state.operation), false);
  assert.equal(installationRun.complete(state.operation, 1), true);
  assert.deepEqual(state.sequences(nextGeneration, state.operation), [1]);
  assert.deepEqual(state.sequences(otherInstallation, state.operation), [1]);
});
