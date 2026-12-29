import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { createRegistry } from './registry.mjs';
import { applyWindowsLifecycleEvent } from './windows-owner-lifecycle.mjs';
import { openWindowsReporterState, runWindowsReporter } from './windows-reporter.mjs';
import { lifecycleEvent, nativeObservations } from './tests/windows-native-report.mjs';

test('native ownership observations fence delayed results and recover collector deduplication', async t => {
  const [running, switched, stopped, login, logoff, relaunch] = nativeObservations();
  assert.equal(switched.instance, running.instance);
  assert.equal(switched.generation, running.generation + 2);

  const directory = mkdtempSync(join(tmpdir(), 'rete-native-report-'));
  const registryPath = join(directory, 'registry.sqlite');
  const ownerPath = join(directory, 'owner.sqlite');
  const organization = { id: 'synthetic-org', label: 'Synthetic' };
  const admin = { id: 'admin', role: 'admin', label: 'Admin', issuer: 'issuer', subject: 'admin', sites: [] };
  const device = { id: 'pc1', site: 's1', name: 'Synthetic PC', generation: 1, fingerprint: 'a'.repeat(64) };
  const installation = randomUUID();
  let registry;
  let ownership;
  function close() {
    ownership?.close();
    registry?.close();
    ownership = undefined;
    registry = undefined;
  }
  t.after(() => {
    close();
    rmSync(directory, { recursive: true, force: true });
  });
  function open() {
    close();
    registry = createRegistry({
      db: registryPath, organization, devices: [device], members: [admin],
      sites: [{ id: 's1', label: 'Site' }],
    });
    ownership = openWindowsReporterState(ownerPath);
  }
  const binding = scope => ({
    installation, organizationId: organization.id, id: device.id, generation: device.generation, scope,
  });
  const event = (row, revision) => lifecycleEvent(row, binding(row.scope), revision);
  const apply = (row, revision) => applyWindowsLifecycleEvent(ownership, event(row, revision));
  const reportBody = sequence => ({
    id: device.id, generation: device.generation, os: 'windows', version: '1.0.0', sequence,
  });
  const report = (owner, sequence, before = async () => {}) => runWindowsReporter({
    ownership, ...owner,
    url: new URL('https://127.0.0.1/api/management/reports'), tls: {},
    body: reportBody(sequence), signal: new AbortController().signal,
    lease: (_url, _tls, request) => registry.reportLease(device.fingerprint, request),
    persistSequence() {},
    async sendWithAdmission(_url, _tls, payload, deadline, admit) {
      await before();
      deadline.throwIfAborted();
      admit();
      registry.report(device.fingerprint, payload);
    },
  });
  const watch = () => registry.reportWatch(admin, device.id, {
    action: 'start', operationId: randomUUID(),
    revision: registry.reportWatch(admin, device.id).revision,
  }).watch.operationId;
  const history = () => registry.detail(admin, device.id).device.recentReports.map(row => row.sequence);
  function resultCount() {
    const db = new DatabaseSync(ownerPath, { readOnly: true });
    try {
      return db.prepare('SELECT count(*) AS total FROM windows_reporter_result').get().total;
    } finally {
      db.close();
    }
  }

  open();
  const service = apply(running, null);
  assert.equal(service.state, 'selected');
  assert.equal(service.candidate.role, 'service');
  watch();
  assert.deepEqual(await report(service, 1), { state: 'accepted' });
  assert.equal(apply(stopped, service.revision).state, 'cleared');

  device.generation += 1;
  device.fingerprint = 'b'.repeat(64);
  open();
  const pendingTray = apply(login, ownership.revision(installation));
  assert.equal(pendingTray.state, 'selected');
  assert.equal(pendingTray.candidate.role, 'tray');
  const interruptedOperation = watch();
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const delayed = report(pendingTray, 1, async () => {
    entered.resolve('at-admission');
    await release.promise;
  });
  try {
    assert.equal(await Promise.race([entered.promise, delayed]), 'at-admission');
    assert.equal(apply(logoff, pendingTray.revision).state, 'cleared');
  } finally {
    release.resolve();
  }
  assert.deepEqual(await delayed, { state: 'superseded' });
  assert.deepEqual(history(), []);
  assert.equal(resultCount(), 1);

  const clearedRevision = ownership.revision(installation);
  open();
  assert.equal(ownership.revision(installation), clearedRevision);
  assert.equal(apply(login, pendingTray.revision).state, 'stale');
  assert.equal(applyWindowsLifecycleEvent(ownership, lifecycleEvent(
    running, service.binding, clearedRevision,
  )).state, 'stale');
  const current = apply(relaunch, clearedRevision);
  assert.equal(current.state, 'selected');
  assert.notEqual(current.candidate.instance, pendingTray.candidate.instance);
  assert.deepEqual(await report(pendingTray, 1), { state: 'standby' });
  registry.reportWatch(admin, device.id, {
    action: 'cancel', operationId: interruptedOperation,
    revision: registry.reportWatch(admin, device.id).revision,
  });
  const operation = watch();
  const results = await Promise.all([report(current, 1), report(current, 1)]);
  assert.deepEqual(results.map(result => result.state).sort(), ['accepted', 'standby']);
  assert.deepEqual(history(), [1]);
  assert.throws(() => registry.report(device.fingerprint, reportBody(1)),
    { status: 409, code: 'invalid-sequence' });
  assert.equal(resultCount(), 2);

  open();
  assert.deepEqual(history(), [1]);
  const run = ownership.begin(current.binding, current.revision, current.candidate);
  assert.ok(run);
  try {
    assert.equal(run.hasResult(operation), true);
    assert.equal(run.complete(operation, 2), false);
  } finally {
    run.release();
  }
  assert.equal(resultCount(), 2);
});
