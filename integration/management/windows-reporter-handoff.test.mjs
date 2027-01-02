import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { assertReceipt, candidate, finishReporter, localResult, reporterFixture } from './windows-reporter-loopback.mjs';
import { reporterBody } from './windows-reporter-process.mjs';

const forbidden = { status: 403, code: 'forbidden' };

// Startup vs active budget: prewarm forks workers and waits for each child's explicit
// first IPC 'ready' message (sent after module imports). The 90s startup/idling watchdog
// covers those cold starts; the 10s hard watchdog only runs once start(task) begins an
// active run.
async function prewarm(f, count) {
  const workers = Array.from({ length: count }, () => f.worker());
  await Promise.all(workers.map(worker => worker.ready));
  return workers;
}

async function expectOutcome(f, task, state, phases = [], worker = f.worker()) {
  assert.deepEqual(await f.drive(worker, task), { result: { state }, phases });
  assert.deepEqual(await worker.closed, { code: 0, signal: null });
}

test('logout and SIGTERM fence local completion while registry receipts survive restart', async t => {
  const f = reporterFixture(t);
  const binding = f.binding;
  const firstFingerprint = f.fingerprint;
  const firstTray = candidate('tray');
  const initial = {
    binding, candidate: firstTray, revision: f.setOwner(binding, null, firstTray), sequence: 1,
  };
  // Cold starts for the first, second, and three standby processes happen before the
  // first watch/task so they cannot consume the active run's 10s hard watchdog.
  const [first, firstStandby, loginStandby, second, finalStandby] = await prewarm(f, 5);
  const firstOperation = f.startWatch();
  const { body: firstBody } = await f.drive(first, initial);
  assert.deepEqual(f.report(firstFingerprint, firstBody), { accepted: true });
  const loggedOut = f.setOwner(binding, initial.revision, null);
  await expectOutcome(f, { ...initial, sequence: 2 }, 'standby', [], firstStandby);
  assertReceipt(f, binding, firstOperation, 1);

  const secondTray = candidate('tray');
  const login = f.setOwner(binding, loggedOut, secondTray);
  await expectOutcome(f, { ...initial, revision: login, sequence: 2 }, 'standby', [], loginStandby);
  const secondOperation = f.startWatch();
  assert.notEqual(first.pid, second.pid);
  const session = { binding, candidate: secondTray, revision: login, sequence: 2 };
  const { body: secondBody } = await f.drive(second, session);
  await finishReporter(first, 'superseded');
  // The old process's release must leave the new process's run slot held.
  await expectOutcome(f, { ...session, sequence: 3 }, 'standby', [], finalStandby);
  assert.deepEqual(f.report(firstFingerprint, secondBody), { accepted: true });
  assert.equal(second.stop('SIGTERM'), true);
  assert.deepEqual(await second.closed, { code: null, signal: 'SIGTERM' });

  f.reopen();
  assertReceipt(f, binding, secondOperation, 2);
  assert.deepEqual(f.results(), []);
  assert.deepEqual(f.history(), [2, 1]);
  for (const body of [firstBody, secondBody]) {
    assert.throws(() => f.report(firstFingerprint, body), { status: 409, code: 'invalid-sequence' });
  }
  // An abandoned run still owns the slot until the controller replaces the revision.
  await expectOutcome(f, { ...session, sequence: 3 }, 'standby');
  const restarted = candidate('tray');
  const recovered = f.setOwner(binding, login, restarted);
  await expectOutcome(f, { binding, revision: recovered, candidate: restarted, sequence: 3 }, 'idle', ['claim']);
  assertReceipt(f, binding, secondOperation, 2);

  f.reopen({ id: binding.id, generation: 2, fingerprint: 'b'.repeat(64), site: 's1', name: 'Synthetic PC' });
  const replacement = f.binding;
  const replacementOperation = f.startWatch();
  const replacementTray = candidate('tray');
  const revision = f.setOwner(replacement, recovered, replacementTray);
  await expectOutcome(f, { binding, revision: recovered, candidate: restarted, sequence: 3 }, 'standby');

  const newBody = reporterBody(replacement, 1);
  assert.throws(() => f.report(firstFingerprint, newBody), forbidden);
  assert.throws(() => f.report(f.fingerprint, firstBody), forbidden);
  for (const [fingerprint, body] of [[firstFingerprint, newBody], [f.fingerprint, firstBody]]) {
    const { id, generation, sequence } = body;
    assert.throws(() => f.lease(fingerprint, { id, generation, sequence,
      requestId: randomUUID(), action: 'claim' }), forbidden);
  }
  assert.deepEqual(f.attempts(replacementOperation), []);
  const worker = f.worker();
  assert.deepEqual((await f.drive(worker, {
    binding: replacement, revision, candidate: replacementTray, sequence: 1,
  })).body, newBody);
  assert.deepEqual(f.report(f.fingerprint, newBody), { accepted: true });
  await finishReporter(worker, 'accepted');
  assertReceipt(f, replacement, replacementOperation, 1);
  assert.deepEqual(f.history(), [1]);
  assert.deepEqual(f.results(), [localResult(replacement, replacementOperation, 1)]);
});
