import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { openWindowsReporterState } from './windows-reporter.mjs';
import {
  applyWindowsLifecycleEvent, openWindowsLifecycleState, runWindowsLifecycleReporter,
} from './windows-owner-lifecycle.mjs';

for (const open of [openWindowsReporterState, openWindowsLifecycleState]) {
  test(open.name + ' rejects lower generations even with the latest revision', async t => {
    const directory = mkdtempSync(join(tmpdir(), 'rete-owner-order-'));
    const path = join(directory, 'owners.sqlite');
    const installation = randomUUID();
    const event = (generation, expectedRevision, active = true) => ({
      kind: 'lifecycle', expectedRevision, mode: 'system', session: null,
      binding: { installation, organizationId: 'org', id: 'pc', generation, scope: 'system' },
      service: active ? { active, instance: randomUUID() } : { active },
    });
    let state = open(path);
    t.after(() => {
      state?.close();
      rmSync(directory, { recursive: true, force: true });
    });
    function reopen() {
      state.close();
      state = undefined;
      state = open(path);
    }
    async function rejectRollback(revision) {
      for (const active of [true, false]) {
        const callbacks = { get signal() { assert.fail('stale reporter invoked'); } };
        const result = await runWindowsLifecycleReporter(state, event(1, revision, active), callbacks);
        assert.equal(result.state, 'stale');
        assert.equal(state.revision(installation), revision);
      }
    }
    const first = applyWindowsLifecycleEvent(state, event(1, null));
    assert.equal(first.state, 'selected');
    const current = applyWindowsLifecycleEvent(state, event(2, first.revision));
    assert.equal(current.state, 'selected');
    await rejectRollback(current.revision);
    reopen();
    await rejectRollback(current.revision);
    const run = state.begin(current.binding, current.revision, current.candidate);
    assert.ok(run);
    run.release();
    const cleared = applyWindowsLifecycleEvent(state, event(2, current.revision, false));
    assert.equal(cleared.state, 'cleared');
    reopen();
    await rejectRollback(cleared.revision);
    const fresh = applyWindowsLifecycleEvent(state, event(3, cleared.revision));
    assert.equal(fresh.state, 'selected');
    assert.notEqual(fresh.revision, cleared.revision);
  });
}

test('cold lifecycle open checks a persisted generation absent from process memory', t => {
  const directory = mkdtempSync(join(tmpdir(), 'rete-owner-cold-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const path = join(directory, 'owner.sqlite');
  const binding = {
    installation: randomUUID(), organizationId: 'org', id: 'pc', scope: 'system', generation: 2,
  };
  const writer = openWindowsReporterState(path);
  let revision;
  try {
    revision = writer.setOwner(binding, null, null);
    assert.ok(revision);
  } finally {
    writer.close();
  }
  const state = openWindowsLifecycleState(path);
  try {
    const elect = generation => applyWindowsLifecycleEvent(state, {
      kind: 'lifecycle', mode: 'system', expectedRevision: revision, session: null,
      binding: { ...binding, generation }, service: { active: true, instance: randomUUID() },
    });
    assert.equal(elect(1).state, 'stale');
    assert.equal(state.revision(binding.installation), revision);
    assert.equal(elect(2).state, 'selected');
  } finally {
    state.close();
  }
});
