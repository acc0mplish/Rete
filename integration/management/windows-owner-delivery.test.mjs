import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { openWindowsReporterState } from './windows-reporter.mjs';
import { applyWindowsLifecycleEvent, runWindowsLifecycleReporter } from './windows-owner-lifecycle.mjs';

test('lifecycle refuses deferred legacy delivery even before logoff', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'rete-delivery-'));
  const ownership = openWindowsReporterState(join(directory, 'owner.sqlite'));
  t.after(() => { ownership.close(); rmSync(directory, { recursive: true, force: true }); });
  const binding = { installation: randomUUID(), organizationId: 'org', id: 'pc', generation: 1, scope: 'user' };
  const event = {
    kind: 'lifecycle', binding, mode: 'user', expectedRevision: null, service: null,
    session: { active: true, sessionId: randomUUID(), instance: randomUUID() },
  };
  const gate = Promise.withResolvers();
  let calls = 0;
  let writes = 0;
  await assert.rejects(runWindowsLifecycleReporter(ownership, event, {
    signal: new AbortController().signal,
    body: { id: 'pc', generation: 1, sequence: 1, os: 'windows', version: '1.0.0' },
    lease() { throw new Error('unexpected lease'); },
    persistSequence() {},
    async send() {
      calls++;
      await gate.promise;
      writes++;
    },
  }), /requires sendWithAdmission/);
  const expectedRevision = ownership.revision(binding.installation);
  assert.equal(applyWindowsLifecycleEvent(ownership, {
    ...event, expectedRevision, session: { active: false },
  }).state, 'cleared');
  gate.resolve();
  await gate.promise;
  assert.equal(calls, 0);
  assert.equal(writes, 0);
});
