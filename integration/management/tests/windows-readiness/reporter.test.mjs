import assert from 'node:assert/strict';
import { test } from 'node:test';
import { runDurableWindowsReporter, sendReport } from '../../report.mjs';
import { sendWatchLease } from '../../watch-transport.mjs';
import { reporterTlsFixture } from '../../windows-reporter-tls.mjs';
import { body, checks, encode, specimen } from './sample.mjs';

async function setup(t, scope = 'system') {
  const fixture = await reporterTlsFixture(t);
  await fixture.start();
  const state = fixture.openState();
  const binding = fixture.binding('pc1', scope);
  const candidate = fixture.candidate(scope === 'system' ? 'service' : 'tray');
  const revision = state.setOwner(binding, null, candidate);
  assert.ok(revision);
  const watch = fixture.watch(binding.id);
  const report = {
    ...body, id: binding.id, generation: binding.generation, sequence: 1,
    preflight: { ...body.preflight },
  };
  return {
    fixture, state, binding, candidate, revision, watch, report,
    run(options = {}) {
      return runDurableWindowsReporter({
        ownership: state, binding, candidate, revision, url: fixture.url,
        tls: fixture.credentials.pc1, body: report, signal: AbortSignal.timeout(10000),
        ...options,
      });
    },
  };
}

function fresh(f, sampledAt = Date.now()) {
  const { id, generation, scope } = f.binding;
  return encode({
    ...specimen, id, generation, sampledAt,
    checks: scope === 'user' ? { ...checks, install: 'user', service: 'not-applicable' } : checks,
  });
}

function assertUnreported(f) {
  assert.deepEqual(f.fixture.history('pc1'), []);
  assert.deepEqual(f.fixture.results(), []);
  assert.equal(Object.hasOwn(f.fixture.device('pc1'), 'preflight'), false);
}

for (const scope of ['system', 'user']) {
  test(`selected ${scope} owner persists readiness once through mTLS`, async t => {
    const f = await setup(t, scope);
    const { fixture, report } = f;
    const readiness = fresh(f);
    const expected = {
      ...body.preflight, ...checks, install: scope,
      service: scope === 'system' ? 'running' : 'not-applicable',
    };

    await assert.rejects(f.run({ readiness, tls: fixture.credentials.pc2 }));
    assertUnreported(f);
    assert.equal(fixture.sequence(), 0);

    const phases = [];
    assert.deepEqual(await f.run({
      readiness,
      async lease(...args) {
        const reply = await sendWatchLease(...args);
        phases.push(args[2].action);
        if (args[2].action === 'claim') {
          readiness.fill(0);
          report.preflight.arch = 'x64';
          report.preflight.requiredMiB = 1;
        }
        return reply;
      },
    }), { state: 'accepted' });
    assert.deepEqual(phases, ['claim', 'start']);
    const observed = fixture.device('pc1');
    assert.deepEqual(observed.preflight, { ...expected, receivedAt: observed.lastReportAt });
    assert.equal(fixture.currentWatch('pc1').state, 'received');

    await assert.rejects(sendReport(
      fixture.url, fixture.credentials.pc1, report, AbortSignal.timeout(10000),
    ), { message: 'Report rejected (HTTP 409)' });
    await fixture.start();
    assert.deepEqual(await f.run({ readiness: fresh(f), body: { ...report, sequence: 2 } }), { state: 'idle' });
    assert.deepEqual(fixture.device('pc1').preflight, observed.preflight);
    assert.deepEqual(fixture.history('pc1'), [1]);
    assert.deepEqual(fixture.results(), [{ operation: f.watch.operationId, sequence: 1 }]);
  });
}

test('conflicting build profiles fail before lease and a matching full build succeeds', async t => {
  const f = await setup(t);
  const desktop = {
    schemaVersion: 1, os: body.os, version: body.version, terminalExcluded: false, microphoneExcluded: false,
  };
  let calls = 0;
  const lease = () => { calls++; throw new Error('Unexpected lease'); };
  for (const profile of ['agent', 'controller']) {
    for (const claim of [
      { desktopBuild: { ...desktop, profile } },
      { frontendBuild: { profile, terminal: true, clipboard: false } },
      { features: { profile, modules: { terminal: 'available' } } },
    ]) await assert.rejects(f.run({ body: { ...f.report, ...claim }, readiness: fresh(f), lease }),
      { message: 'Invalid Windows readiness' });
  }
  assert.equal(calls, 0);
  assert.equal(f.fixture.sequence(), 0);
  assertUnreported(f);
  const report = { ...f.report, desktopBuild: { ...desktop, profile: 'full' } };
  assert.deepEqual(await f.run({ body: report, readiness: fresh(f) }), { state: 'accepted' });
});

test('old ownership denies readiness before validation or lease and expired input never claims', async t => {
  const f = await setup(t);
  const nextOwner = f.fixture.candidate('service');
  const nextRevision = f.state.setOwner(f.binding, f.revision, nextOwner);
  assert.ok(nextRevision);
  let leaseCalls = 0;
  const lease = () => {
    leaseCalls += 1;
    throw new Error('Unexpected lease');
  };
  assert.deepEqual(await f.run({ readiness: Buffer.alloc(0), lease }), { state: 'standby' });
  await assert.rejects(f.run({
    readiness: fresh(f, Date.now() - 45001), candidate: nextOwner, revision: nextRevision, lease,
  }));
  assert.equal(leaseCalls, 0);
  assert.equal(f.fixture.sequence(), 0);
  assert.equal(f.fixture.currentWatch('pc1').state, 'waiting');
  assertUnreported(f);
});

test('readiness that expires after lease start is denied before the mTLS report write', async t => {
  const f = await setup(t);
  const now = Date.now;
  const phases = [];
  try {
    await assert.rejects(f.run({
      readiness: fresh(f, now() - 35000),
      async lease(...args) {
        const reply = await sendWatchLease(...args);
        phases.push(args[2].action);
        if (args[2].action === 'start') Date.now = () => now() + 20000;
        return reply;
      },
    }));
  } finally {
    Date.now = now;
  }
  assert.deepEqual(phases, ['claim', 'start']);
  assert.equal(f.fixture.sequence(), 1);
  assertUnreported(f);
});

test('monotonic rollback after a real lease start blocks the report write', async t => {
  const f = await setup(t);
  let monotonic = 1000;
  const clock = t.mock.method(performance, 'now', () => monotonic);
  const phases = [];
  try {
    await assert.rejects(f.run({
      readiness: fresh(f),
      async lease(...args) {
        const reply = await sendWatchLease(...args);
        phases.push(args[2].action);
        if (args[2].action === 'start') monotonic -= 1;
        return reply;
      },
    }));
  } finally {
    clock.mock.restore();
  }
  assert.deepEqual(phases, ['claim', 'start']);
  assert.equal(f.fixture.sequence(), 1);
  assertUnreported(f);
});

test('owner superseded after a real lease start cannot write readiness', async t => {
  const f = await setup(t);
  let nextRevision;
  const next = f.fixture.candidate('service');
  const outcome = await f.run({
    readiness: fresh(f),
    async lease(...args) {
      const reply = await sendWatchLease(...args);
      if (args[2].action === 'start') nextRevision = f.state.setOwner(f.binding, f.revision, next);
      return reply;
    },
  });
  assert.ok(nextRevision);
  assert.deepEqual(outcome, { state: 'superseded' });
  assertUnreported(f);
});

test('omitted Windows readiness preserves the stock preflight', async t => {
  const f = await setup(t);
  assert.deepEqual(await f.run(), { state: 'accepted' });
  const observed = f.fixture.device('pc1');
  assert.deepEqual(observed.preflight, { ...body.preflight, receivedAt: observed.lastReportAt });
});
