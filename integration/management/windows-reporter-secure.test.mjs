import assert from 'node:assert/strict';
import { test } from 'node:test';
import { assertReceipt, candidate, finishReporter, localResult, reporterFixture } from './windows-reporter-loopback.mjs';

for (const { scope, role, competingRole } of [
  { scope: 'system', role: 'service', competingRole: 'tray' },
  { scope: 'user', role: 'tray' },
]) {
  test(`${scope} reporter processes finalize one registry watch and one local result`, async t => {
    const f = reporterFixture(t, scope);
    const binding = f.binding;
    const owner = candidate(role);
    const revision = f.setOwner(binding, null, owner);
    const operation = f.startWatch();
    const workers = [f.worker(), f.worker()];
    assert.ok(workers.every(worker => Number.isInteger(worker.pid)));
    assert.notEqual(workers[0].pid, workers[1].pid);

    const outcomes = await Promise.all(workers.map((worker, index) => f.drive(worker, {
      binding, revision, candidate: index && competingRole ? candidate(competingRole) : owner,
      sequence: index + 1,
    })));
    const winners = outcomes.flatMap((outcome, index) => outcome.body ? [index] : []);
    assert.equal(winners.length, 1);
    const [winner] = winners;
    if (competingRole) assert.equal(winner, 0);
    const loser = 1 - winner;
    assert.deepEqual(outcomes[loser], { result: { state: 'standby' }, phases: [] });
    assert.deepEqual(await workers[loser].closed, { code: 0, signal: null });
    const { body } = outcomes[winner];
    assert.equal(body.sequence, winner + 1);
    assert.deepEqual(f.history(), []);
    assert.deepEqual(f.results(), []);
    assert.deepEqual(f.attempts(operation), [{
      operation_id: operation, id: binding.id, generation: binding.generation,
      sequence: body.sequence, attempt: 1, state: 'started',
    }]);

    assert.deepEqual(f.report(f.fingerprint, body), { accepted: true });
    await finishReporter(workers[winner], 'accepted');
    f.reopen();
    assert.throws(() => f.report(f.fingerprint, body), { status: 409, code: 'invalid-sequence' });
    assertReceipt(f, binding, operation, body.sequence);
    assert.deepEqual(f.history(), [body.sequence]);

    const restarted = candidate(role);
    const next = f.setOwner(binding, revision, restarted);
    const worker = f.worker();
    assert.deepEqual(await f.drive(worker, { binding, revision: next, candidate: restarted, sequence: 3 }),
      { result: { state: 'idle' }, phases: ['claim'] });
    assert.deepEqual(await worker.closed, { code: 0, signal: null });
    f.assertLocalDedup(binding, next, restarted, operation);
    assert.deepEqual(f.results(), [localResult(binding, operation, body.sequence)]);
  });
}
