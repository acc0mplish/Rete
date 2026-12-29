import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createRegistry } from './registry.mjs';
import { openWindowsReporterState, runWindowsReporter } from './windows-reporter.mjs';
import {
  applyWindowsLifecycleEvent, runWindowsLifecycleReporter,
} from './windows-owner-lifecycle.mjs';

const organization = { id: 'synthetic-org', label: 'Synthetic' };
const admin = { id: 'admin', role: 'admin', label: 'Admin', issuer: 'issuer', subject: 'admin', sites: [] };
const device = { id: 'pc1', site: 's1', name: 'Synthetic PC', generation: 1, fingerprint: 'a'.repeat(64) };

function fixture(t, scope) {
  const directory = mkdtempSync(join(tmpdir(), 'rete-owner-lifecycle-'));
  const registryPath = join(directory, 'registry.sqlite');
  const ownerPath = join(directory, 'owner.sqlite');
  const registry = createRegistry({
    db: registryPath, organization, devices: [device],
    sites: [{ id: 's1', label: 'Site' }], members: [admin],
  });
  const ownership = openWindowsReporterState(ownerPath);
  t.after(() => {
    ownership.close();
    registry.close();
    rmSync(directory, { recursive: true, force: true });
  });
  const binding = {
    installation: randomUUID(), organizationId: organization.id,
    id: device.id, generation: device.generation, scope,
  };
  const sent = [];
  const startWatch = () => {
    const revision = registry.reportWatch(admin, device.id).revision;
    return registry.reportWatch(admin, device.id, {
      action: 'start', revision, operationId: randomUUID(),
    }).watch.operationId;
  };
  const callbacks = (sequence, extra) => ({
    url: new URL('https://127.0.0.1/api/management/reports'), tls: {},
    body: { id: binding.id, generation: binding.generation, sequence, os: 'windows', version: '1.0.0' },
    signal: new AbortController().signal,
    lease: (_url, _tls, request) => registry.reportLease(device.fingerprint, request),
    persistSequence() {},
    async sendWithAdmission(_url, _tls, payload, deadline, admit) {
      deadline.throwIfAborted();
      await extra?.(payload);
      admit();
      registry.report(device.fingerprint, payload);
      sent.push(payload.sequence);
    },
  });
  return {
    binding, ownership, registry, sent, startWatch, callbacks,
    history: () => registry.detail(admin, device.id).device.recentReports.map(report => report.sequence),
    report: (sequence, revision, candidate, extra) => runWindowsReporter({
      ...callbacks(sequence, extra), ownership, binding, revision, candidate,
    }),
    async deliver(event, sequence) {
      startWatch();
      return runWindowsLifecycleReporter(ownership, event, callbacks(sequence));
    },
  };
}

const serviceState = (active, instance = randomUUID()) => active ? { active, instance } : { active };
const sessionState = (active, sessionId = randomUUID(), instance = randomUUID()) =>
  active ? { active, sessionId, instance } : { active };
const event = (binding, expectedRevision, service, session, mode = binding.scope) =>
  ({ kind: 'lifecycle', binding, expectedRevision, mode, service, session });

test('system activation selects one service and fences stale instances', async t => {
  const f = fixture(t, 'system');
  const first = randomUUID();
  const session = sessionState(true);
  const accepted = await f.deliver(event(f.binding, null, serviceState(true, first), session), 1);
  assert.equal(accepted.state, 'selected');
  assert.deepEqual(accepted.candidate, { role: 'service', instance: first });
  assert.deepEqual(accepted.outcome, { state: 'accepted' });
  assert.deepEqual(f.sent, [1]);
  assert.deepEqual(f.history(), [1]);

  const stopped = applyWindowsLifecycleEvent(
    f.ownership, event(f.binding, accepted.revision, serviceState(false), session),
  );
  assert.equal(stopped.state, 'cleared');
  const delayed = applyWindowsLifecycleEvent(
    f.ownership, event(f.binding, accepted.revision, serviceState(true, randomUUID()), session),
  );
  assert.equal(delayed.state, 'stale');
  assert.equal(f.ownership.revision(f.binding.installation), stopped.revision);
  assert.deepEqual(await f.report(2, accepted.revision, { role: 'service', instance: first }),
    { state: 'standby' });
  assert.deepEqual(f.sent, [1]);

  const second = randomUUID();
  const resumed = await f.deliver(
    event(f.binding, stopped.revision, serviceState(true, second), session), 2,
  );
  assert.equal(resumed.state, 'selected');
  assert.deepEqual(resumed.candidate, { role: 'service', instance: second });
  assert.deepEqual(resumed.outcome, { state: 'accepted' });
  assert.deepEqual(f.sent, [1, 2]);
  assert.deepEqual(f.history(), [2, 1]);
});

test('user installation tracks one tray across logins, logoff and concurrent launches', async t => {
  const f = fixture(t, 'user');
  const sessionA = randomUUID();
  const trayA = randomUUID();
  const first = await f.deliver(
    event(f.binding, null, null, { active: true, sessionId: sessionA, instance: trayA }), 1,
  );
  assert.equal(first.state, 'selected');
  assert.deepEqual(first.outcome, { state: 'accepted' });

  const trayB = randomUUID();
  const chosen = applyWindowsLifecycleEvent(f.ownership,
    event(f.binding, first.revision, null, { active: true, sessionId: sessionA, instance: trayB }));
  assert.equal(chosen.state, 'selected');
  const loser = applyWindowsLifecycleEvent(f.ownership,
    event(f.binding, first.revision, null, { active: true, sessionId: sessionA, instance: randomUUID() }));
  assert.equal(loser.state, 'stale');
  assert.equal(chosen.candidate.instance, trayB);
  assert.deepEqual(await f.report(2, first.revision, first.candidate), { state: 'standby' });
  assert.deepEqual(f.sent, [1]);

  f.startWatch();
  assert.deepEqual(await f.report(2, chosen.revision, chosen.candidate), { state: 'accepted' });
  const loggedOff = applyWindowsLifecycleEvent(
    f.ownership, event(f.binding, chosen.revision, null, { active: false }),
  );
  assert.equal(loggedOff.state, 'cleared');
  assert.deepEqual(await f.report(3, chosen.revision, chosen.candidate), { state: 'standby' });

  const sessionB = randomUUID();
  const relogin = await f.deliver(event(f.binding, loggedOff.revision, null, {
    active: true, sessionId: sessionB, instance: randomUUID(),
  }), 3);
  assert.equal(relogin.state, 'selected');
  assert.deepEqual(relogin.outcome, { state: 'accepted' });
  const delayedLogoff = applyWindowsLifecycleEvent(
    f.ownership, event(f.binding, chosen.revision, null, { active: false }),
  );
  assert.equal(delayedLogoff.state, 'stale');
  assert.equal(f.ownership.revision(f.binding.installation), relogin.revision);
  assert.deepEqual(f.sent, [1, 2, 3]);
  assert.deepEqual(f.history(), [3, 2, 1]);
});

test('untrusted, contradictory and stale lifecycle events fail closed', async t => {
  const f = fixture(t, 'system');
  const instance = randomUUID();
  const session = sessionState(true);
  const selected = applyWindowsLifecycleEvent(
    f.ownership, event(f.binding, null, serviceState(true, instance), session),
  );
  assert.equal(selected.state, 'selected');
  const revision = selected.revision;
  const valid = event(f.binding, revision, serviceState(true, instance), session);
  const cases = [
    [null, 'invalid'],
    [{ ...valid, kind: 'other' }, 'invalid'],
    [{ ...valid, extra: true }, 'invalid'],
    [event(f.binding, 'not-a-uuid', serviceState(true, instance), session), 'invalid'],
    [event({ ...f.binding, organizationId: 'bad id' }, revision, serviceState(true, instance), session), 'invalid'],
    [event(f.binding, revision, { active: true }, session), 'invalid'],
    [event(f.binding, revision, serviceState(true, instance), { active: true }), 'invalid'],
    [event(f.binding, revision, null, session), 'ambiguous'],
    [event(f.binding, revision, serviceState(true, instance), null, 'user'), 'ambiguous'],
    [event({ ...f.binding, scope: 'user' }, revision, serviceState(true, instance), session), 'ambiguous'],
    [event(f.binding, null, serviceState(true, randomUUID()), session), 'stale'],
  ];
  for (const [candidate, expected] of cases) {
    assert.equal(applyWindowsLifecycleEvent(f.ownership, candidate).state, expected);
    assert.equal(f.ownership.revision(f.binding.installation), revision);
  }
});
