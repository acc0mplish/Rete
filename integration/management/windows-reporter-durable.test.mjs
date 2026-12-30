import assert from 'node:assert/strict';
import { test } from 'node:test';
import { sendReport } from './report-ack.mjs';
import { sendWatchLease } from './watch-transport.mjs';
import { reporterBody } from './windows-reporter-process.mjs';
import { reporterTlsFixture } from './windows-reporter-tls.mjs';

function pauseLease(action) {
  const entered = Promise.withResolvers();
  const resume = Promise.withResolvers();
  return {
    entered: entered.promise,
    release: resume.resolve,
    async lease(url, tls, body, signal) {
      const reply = await sendWatchLease(url, tls, body, signal);
      if (body.action === action) {
        entered.resolve();
        await resume.promise;
      }
      signal.throwIfAborted();
      return reply;
    },
  };
}

function assertAccepted(f, watch, sequence) {
  const devices = f.registry.list(f.admin, new URLSearchParams()).items;
  assert.equal(devices.filter(device => device.id === 'pc1').length, 1);
  assert.deepEqual(f.history('pc1'), [sequence]);
  assert.deepEqual(f.history('pc2'), []);
  assert.deepEqual(f.results(), [{ operation: watch.operationId, sequence }]);
  assert.deepEqual([f.currentWatch('pc1').state, f.currentWatch('pc1').sequence],
    ['received', sequence]);
  assert.equal(f.sequence(), sequence);
}

test('delayed tray and service cannot publish across owner changes and restart', async t => {
  const f = await reporterTlsFixture(t);
  await f.start();
  const first = f.openState();
  const second = f.openState();
  const binding = f.binding('pc1', 'user');
  const tray = f.candidate('tray');
  const service = f.candidate('service');
  const revision = first.setOwner(binding, null, tray);
  assert.ok(revision);
  const forbiddenLease = () => assert.fail('Unselected reporter reached the lease');
  for (const candidate of [f.candidate('tray'), service]) {
    assert.deepEqual(await f.run(first, { binding, revision, candidate, lease: forbiddenLease }),
      { state: 'standby' });
  }

  const firstWatch = f.watch('pc1');
  const trayGate = pauseLease('claim');
  const trayReport = f.run(first, { binding, revision, candidate: tray, lease: trayGate.lease });
  const system = { ...binding, scope: 'system' };
  let serviceRevision;
  try {
    await Promise.race([trayGate.entered, trayReport.then(() => assert.fail('Tray did not pause'))]);
    serviceRevision = second.setOwner(system, revision, service);
    assert.ok(serviceRevision);
  } finally {
    trayGate.release();
    assert.deepEqual(await trayReport, { state: 'superseded' });
  }
  assert.equal(f.sequence(), 0);
  f.cancelWatch('pc1', firstWatch.operationId);
  const serviceWatch = f.watch('pc1');

  const serviceGate = pauseLease('start');
  const serviceReport = f.run(second, {
    binding: system, revision: serviceRevision, candidate: service, lease: serviceGate.lease,
  });
  const relogin = f.candidate('tray');
  let reloginRevision;
  try {
    await Promise.race([serviceGate.entered, serviceReport.then(() => assert.fail('Service did not pause'))]);
    assert.equal(f.sequence(), 1);
    reloginRevision = first.setOwner(binding, serviceRevision, relogin);
    assert.ok(reloginRevision);
    f.cancelWatch('pc1', serviceWatch.operationId);
  } finally {
    serviceGate.release();
    assert.deepEqual(await serviceReport, { state: 'superseded' });
  }
  assert.deepEqual(f.history('pc1'), []);

  f.closeState(first);
  f.closeState(second);
  await f.start();
  const restarted = f.openState();
  const watch = f.watch('pc1');
  const selected = { binding, revision: reloginRevision, candidate: relogin };
  assert.deepEqual(await f.run(restarted, selected), { state: 'accepted' });
  assertAccepted(f, watch, 2);
  f.closeState(restarted);
  await f.start();
  assert.deepEqual(await f.run(f.openState(), selected), { state: 'idle' });
  await assert.rejects(
    sendReport(f.url, f.credentials.pc1, reporterBody(binding, 2), AbortSignal.timeout(10_000)),
    { message: 'Report rejected (HTTP 409)' },
  );
  assertAccepted(f, watch, 2);
});

test('rejected reservation leaves no sequence and rejected mTLS report consumes its committed reservation', async t => {
  const f = await reporterTlsFixture(t);
  await f.start();
  const state = f.openState();
  const binding = f.binding('pc1', 'system');
  const candidate = f.candidate('service');
  const revision = state.setOwner(binding, null, candidate);
  const selected = { binding, candidate, revision };
  const rejected = f.watch('pc1');
  f.stateSql(db => db.exec(`
    CREATE TRIGGER reject_sequence BEFORE INSERT ON windows_reporter_sequence
    BEGIN SELECT RAISE(IGNORE); END
  `), false);
  const actions = [];
  await assert.rejects(f.run(state, {
    ...selected,
    lease(url, tls, body, signal) {
      actions.push(body.action);
      return sendWatchLease(url, tls, body, signal);
    },
  }), { message: 'Windows reporter sequence write rejected' });
  assert.deepEqual(actions, ['claim']);
  assert.equal(f.sequence(), 0);
  assert.deepEqual(f.history('pc1'), []);
  assert.deepEqual(f.results(), []);
  f.stateSql(db => db.exec('DROP TRIGGER reject_sequence'), false);
  f.cancelWatch('pc1', rejected.operationId);
  f.watch('pc1');
  await assert.rejects(f.run(state, {
    ...selected,
    async lease(url, tls, body, signal) {
      const reply = await sendWatchLease(url, tls, body, signal);
      if (body.action === 'start') f.control('pc1', 'suspend');
      return reply;
    },
  }), { message: 'Report rejected (HTTP 403)' });
  assert.equal(f.sequence(), 1);
  assert.deepEqual(f.history('pc1'), []);
  assert.deepEqual(f.results(), []);
  assert.equal(f.currentWatch('pc1').state, 'interrupted');
  f.control('pc1', 'resume');

  f.closeState(state);
  await f.start();
  const restarted = f.openState();
  const watch = f.watch('pc1');
  await assert.rejects(f.run(restarted, { ...selected, sequence: 1 }),
    { message: 'Invalid Windows reporter sequence or certificate binding' });
  assert.deepEqual(await f.run(restarted, selected), { state: 'accepted' });
  assertAccepted(f, watch, 2);
});

test('reservation retains the old generation floor and rejects a late run after re-enrollment', async t => {
  const f = await reporterTlsFixture(t);
  const old = f.openState();
  const replacement = f.openState();
  const binding = f.binding('pc1', 'user');
  const tray = f.candidate('tray');
  const oldRevision = old.setOwner(binding, null, tray);
  const prior = old.begin(binding, oldRevision, tray);
  const fingerprint = 'a'.repeat(64);
  assert.equal(prior.reservation.reserve(fingerprint, 7), true);

  const nextBinding = { ...binding, generation: binding.generation + 1 };
  const nextTray = f.candidate('tray');
  const nextRevision = replacement.setOwner(nextBinding, oldRevision, nextTray);
  const current = replacement.begin(nextBinding, nextRevision, nextTray);
  assert.equal(current.reservation.sequence(), 0);
  assert.equal(current.reservation.reserve('b'.repeat(64), 1), true);
  assert.equal(prior.reservation.reserve(fingerprint, 8), false);
  assert.equal(prior.reservation.sequence(), 7);
  assert.equal(current.reservation.sequence(), 1);
  prior.release();
  assert.equal(current.current(), true);
  current.release();
});
