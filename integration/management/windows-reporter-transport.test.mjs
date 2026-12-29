import assert from 'node:assert/strict';
import { test } from 'node:test';
import { sendReport } from './report-ack.mjs';
import { reporterTlsFixture } from './windows-reporter-tls.mjs';
import { reporterBody } from './windows-reporter-process.mjs';

const post = (f, credentials, body) =>
  sendReport(f.url, credentials, body, AbortSignal.timeout(10_000));

test('system service reports over verified mTLS and the server rejects a duplicate sequence', async t => {
  const f = await reporterTlsFixture(t);
  await f.start();
  const state = f.openState();
  const binding = f.binding('pc1', 'system');
  assert.equal(state.setOwner(binding, null, f.candidate('tray')), null);
  const service = f.candidate('service');
  const revision = state.setOwner(binding, null, service);
  assert.ok(revision);

  assert.deepEqual(await f.run(state, {
    binding, revision, candidate: f.candidate('tray'), sequence: 1,
  }), { state: 'standby' });
  const watch = f.watch('pc1');
  assert.deepEqual(await f.run(state, {
    binding, revision, candidate: service, sequence: 1,
  }), { state: 'accepted' });

  assert.deepEqual(
    [f.currentWatch('pc1').state, f.currentWatch('pc1').sequence],
    ['received', 1],
  );
  assert.deepEqual(f.results(), [{ operation: watch.operationId, sequence: 1 }]);
  assert.deepEqual(f.history('pc1'), [1]);
  await assert.rejects(post(f, f.credentials.pc1, reporterBody(binding, 1)), {
    message: 'Report rejected (HTTP 409)',
  });
  assert.deepEqual(f.history('pc1'), [1]);
});

test('user tray rejects another certificate, survives suspension and re-login, and dedups across restart',
  async t => {
    const f = await reporterTlsFixture(t);
    await f.start();
    const state = f.openState();
    const binding = f.binding('pc1', 'user');
    const tray = f.candidate('tray');
    const revision = state.setOwner(binding, null, tray);
    assert.ok(revision);
    f.watch('pc1');
    const body = reporterBody(binding, 1);

    await assert.rejects(f.run(state, {
      binding, revision, candidate: tray, sequence: 1, credentials: f.credentials.pc2,
    }), { message: 'Invalid watch lease response' });
    await assert.rejects(post(f, f.credentials.pc2, body), {
      message: 'Report rejected (HTTP 403)',
    });
    assert.equal(f.currentWatch('pc1').state, 'waiting');
    assert.deepEqual(f.results(), []);

    f.control('pc1', 'suspend');
    assert.equal(f.currentWatch('pc1').state, 'interrupted');
    await assert.rejects(f.run(state, { binding, revision, candidate: tray, sequence: 1 }),
      { message: 'Invalid watch lease response' });
    assert.deepEqual(f.results(), []);
    assert.deepEqual(f.history('pc1'), []);

    f.control('pc1', 'resume');
    const cleared = state.setOwner(binding, revision, null);
    assert.ok(cleared);
    const relogin = f.candidate('tray');
    const next = state.setOwner(binding, cleared, relogin);
    assert.ok(next);
    const watch = f.watch('pc1');
    assert.deepEqual(await f.run(state, {
      binding, revision: next, candidate: relogin, sequence: 1,
    }), { state: 'accepted' });
    assert.deepEqual(f.results(), [{ operation: watch.operationId, sequence: 1 }]);
    await assert.rejects(post(f, f.credentials.pc1, body), {
      message: 'Report rejected (HTTP 409)',
    });
    assert.deepEqual(f.history('pc1'), [1]);

    await f.start();
    assert.deepEqual(
      [f.currentWatch('pc1').state, f.currentWatch('pc1').sequence],
      ['received', 1],
    );
    assert.deepEqual(f.history('pc1'), [1]);
    await assert.rejects(post(f, f.credentials.pc1, body), {
      message: 'Report rejected (HTTP 409)',
    });
    f.watch('pc1');
    assert.deepEqual(await f.run(state, {
      binding, revision: next, candidate: relogin, sequence: 2,
    }), { state: 'accepted' });
    assert.deepEqual(f.history('pc1'), [1, 2]);
  });
