import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { createRegistry } from './registry.mjs';
import { openWindowsReporterState, runWindowsReporter } from './windows-reporter.mjs';
import {
  applyWindowsLifecycleEvent, runWindowsLifecycleReporter,
} from './windows-owner-lifecycle.mjs';
const organization = { id: 'synthetic-org', label: 'Synthetic' };
const admin = { id: 'admin', role: 'admin', label: 'Admin', issuer: 'issuer', subject: 'admin', sites: [] };
const initialDevice = { id: 'pc1', site: 's1', name: 'Synthetic PC', generation: 1, fingerprint: 'a'.repeat(64) };
const activeTray = instance => ({ active: true, sessionId: randomUUID(), instance });
const off = { active: false };
const serviceOn = instance => ({ active: true, instance });
function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), 'rete-owner-restart-'));
  const registryPath = join(directory, 'registry.sqlite');
  const ownerPath = join(directory, 'owner.sqlite');
  const installation = randomUUID();
  let registry;
  let ownership;
  let device = initialDevice;
  const close = () => {
    ownership?.close(); registry?.close(); ownership = undefined; registry = undefined;
  };
  function open(next = device) {
    close(); device = next;
    registry = createRegistry({ db: registryPath, organization, devices: [device],
      sites: [{ id: 's1', label: 'Site' }], members: [admin] });
    ownership = openWindowsReporterState(ownerPath);
  }
  open(initialDevice);
  t.after(() => { close(); rmSync(directory, { recursive: true, force: true }); });
  const startWatch = () => registry.reportWatch(admin, device.id, {
    action: 'start', operationId: randomUUID(),
    revision: registry.reportWatch(admin, device.id).revision,
  }).watch.operationId;
  const callbacks = (binding, sequence, fingerprint = device.fingerprint, extra) => ({
    url: new URL('https://127.0.0.1/api/management/reports'), tls: {},
    body: { id: binding.id, generation: binding.generation, sequence, os: 'windows', version: '1.0.0' },
    signal: new AbortController().signal,
    lease: (_url, _tls, request) => registry.reportLease(fingerprint, request),
    persistSequence() {},
    send(_url, _tls, payload, deadline) {
      assert.equal(arguments.length, 4);
      deadline.throwIfAborted();
      registry.report(fingerprint, payload);
    },
    sendWithAdmission: extra && (async (_url, _tls, payload, deadline, admit) => {
      deadline.throwIfAborted();
      await extra.before?.();
      admit();
      registry.report(fingerprint, payload);
      await extra.after?.();
    }),
  });
  return {
    get ownership() { return ownership; },
    get registry() { return registry; },
    get device() { return device; },
    open, startWatch,
    binding(scope, generation = device.generation) {
      return { installation, organizationId: organization.id, id: device.id, generation, scope };
    },
    async deliver(event, sequence) {
      startWatch();
      return runWindowsLifecycleReporter(ownership, event, {
        ...callbacks(event.binding, sequence, device.fingerprint, {}),
      });
    },
    report(binding, sequence, revision, candidate, extra, fingerprint) {
      return runWindowsReporter({ ...callbacks(binding, sequence, fingerprint, extra),
        ownership, binding, revision, candidate });
    },
    history: () => registry.detail(admin, device.id).device.recentReports.map(report => report.sequence),
    results() {
      const db = new DatabaseSync(ownerPath, { readOnly: true });
      try {
        return db.prepare('SELECT binding, operation, sequence FROM windows_reporter_result ORDER BY rowid')
          .all().map(row => ({ ...row }));
      } finally { db.close(); }
    },
  };
}
const event = (binding, expectedRevision, service, session) =>
  ({ kind: 'lifecycle', binding, expectedRevision, mode: binding.scope, service, session });
test('logoff before local delivery prevents a delayed registry write', async t => {
  const f = fixture(t);
  const binding = f.binding('user');
  const login = applyWindowsLifecycleEvent(f.ownership, event(binding, null, null, activeTray(randomUUID())));
  f.startWatch();
  const pending = f.report(binding, 1, login.revision, login.candidate, { before: async () => {
    await Promise.resolve();
    assert.equal(applyWindowsLifecycleEvent(f.ownership, event(binding, login.revision, null, off)).state, 'cleared');
  } });
  assert.deepEqual(await pending, { state: 'superseded' });
  assert.deepEqual(f.history(), []);
  assert.deepEqual(f.results(), []);
});
test('logoff, restart and duplicate competition fence old tray instances', async t => {
  const f = fixture(t);
  const binding = f.binding('user', 1);
  const login = applyWindowsLifecycleEvent(
    f.ownership, event(binding, null, null, activeTray(randomUUID())),
  );
  assert.equal(login.state, 'selected');
  f.startWatch();
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const pending = f.report(binding, 1, login.revision, login.candidate, { after: async () => {
    entered.resolve();
    await release.promise;
  } });
  await entered.promise;
  assert.deepEqual(f.history(), [1]);
  const loggedOff = applyWindowsLifecycleEvent(
    f.ownership, event(binding, login.revision, null, off),
  );
  assert.equal(loggedOff.state, 'cleared');
  release.resolve();
  assert.deepEqual(await pending, { state: 'superseded' });
  assert.deepEqual(f.history(), [1]);
  assert.deepEqual(f.results(), []);
  const delayed = event(binding, login.revision, null, activeTray(randomUUID()));
  assert.equal(applyWindowsLifecycleEvent(f.ownership, delayed).state, 'stale');
  assert.deepEqual(await f.report(binding, 2, login.revision, login.candidate),
    { state: 'standby' });
  f.open();
  assert.equal(f.ownership.revision(binding.installation), loggedOff.revision);
  assert.equal(applyWindowsLifecycleEvent(f.ownership, delayed).state, 'stale');
  const relogin = await f.deliver(event(binding, loggedOff.revision, null,
    activeTray(randomUUID())), 2);
  assert.equal(relogin.state, 'selected');
  assert.deepEqual(relogin.outcome, { state: 'accepted' });
  const raceOperation = f.startWatch();
  const outcomes = await Promise.all([1, 2].map(() =>
    f.report(binding, 3, relogin.revision, relogin.candidate)));
  assert.deepEqual(outcomes.map(outcome => outcome.state).sort(), ['accepted', 'standby']);
  assert.deepEqual(f.history(), [3, 2, 1]);
  assert.equal(f.results().length, 2);
  const duplicate = {
    id: binding.id, generation: 1, sequence: 3, os: 'windows', version: '1.0.0',
  };
  assert.throws(() => f.registry.report(f.device.fingerprint, duplicate),
    { status: 409, code: 'invalid-sequence' });
  f.open();
  const restarted = applyWindowsLifecycleEvent(f.ownership,
    event(binding, relogin.revision, null, activeTray(randomUUID())));
  assert.equal(restarted.state, 'selected');
  const run = f.ownership.begin(binding, restarted.revision, restarted.candidate);
  assert.ok(run);
  try {
    assert.equal(run.hasResult(raceOperation), true);
    assert.equal(run.complete(raceOperation, 4), false);
  } finally {
    run.release();
  }
  assert.deepEqual(f.history(), [3, 2, 1]);
  assert.throws(() => f.registry.report(f.device.fingerprint, duplicate),
    { status: 409, code: 'invalid-sequence' });
});
test('generation replacement and mode change fence the old binding across restart', async t => {
  const f = fixture(t);
  const firstBinding = f.binding('system', 1);
  const serviceInstance = randomUUID();
  const first = await f.deliver(event(firstBinding, null, serviceOn(serviceInstance), null), 1);
  assert.equal(first.state, 'selected');
  assert.deepEqual(first.outcome, { state: 'accepted' });
  assert.deepEqual(f.history(), [1]);
  assert.equal(f.results().length, 1);
  const replacement = { ...initialDevice, generation: 2, fingerprint: 'b'.repeat(64) };
  f.open(replacement);
  const secondBinding = f.binding('user', 2);
  assert.equal(secondBinding.installation, firstBinding.installation);
  const tray = randomUUID();
  const second = await f.deliver(event(secondBinding, first.revision, null, activeTray(tray)), 1);
  assert.equal(second.state, 'selected');
  assert.deepEqual(second.candidate, { role: 'tray', instance: tray });
  assert.deepEqual(second.outcome, { state: 'accepted' });
  assert.deepEqual(f.history(), [1]);
  assert.equal(applyWindowsLifecycleEvent(f.ownership,
    event(firstBinding, first.revision, serviceOn(serviceInstance), null)).state, 'stale');
  assert.deepEqual(await f.report(firstBinding, 2, first.revision, first.candidate, undefined,
    'a'.repeat(64)), { state: 'standby' });
  const body = { id: secondBinding.id, generation: 2, sequence: 1, os: 'windows', version: '1.0.0' };
  assert.throws(() => f.registry.report('a'.repeat(64), body), { status: 403 });
  assert.throws(() => f.registry.report('b'.repeat(64), body),
    { status: 409, code: 'invalid-sequence' });
  f.open(replacement);
  assert.deepEqual(f.history(), [1]);
  assert.throws(() => f.registry.report('b'.repeat(64), body),
    { status: 409, code: 'invalid-sequence' });
  const results = f.results();
  assert.equal(results.length, 2);
  assert.equal(new Set(results.map(row => row.binding)).size, 2);
});

test('independent stores may reuse installation IDs while peers enforce persisted generations', t => {
  const directory = mkdtempSync(join(tmpdir(), 'rete-owner-isolation-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const binding = { installation: randomUUID(), organizationId: 'org', id: 'pc', generation: 1, scope: 'user' };
  const open = name => openWindowsReporterState(join(directory, name));
  const a = open('a.sqlite'), b = open('b.sqlite'), peer = open('a.sqlite');
  try {
    const login = event(binding, null, null, activeTray(randomUUID()));
    const first = applyWindowsLifecycleEvent(a, login);
    assert.equal(first.state, 'selected');
    assert.equal(applyWindowsLifecycleEvent(b, login).state, 'selected');
    const cleared = applyWindowsLifecycleEvent(a, event(binding, first.revision, null, off));
    assert.equal(cleared.state, 'cleared');
    const next = applyWindowsLifecycleEvent(peer, event({ ...binding, generation: 2 },
      cleared.revision, null, activeTray(randomUUID())));
    assert.equal(next.state, 'selected');
    for (const revision of [cleared.revision, next.revision]) {
      assert.equal(applyWindowsLifecycleEvent(a, event(binding, revision, null, off)).state, 'stale');
    }
  } finally {
    peer.close(); b.close(); a.close();
  }
});
