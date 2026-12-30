import assert from 'node:assert/strict';
import { test } from 'node:test';
import { runDurableWindowsReporter } from '../../report.mjs';
import { reporterTlsFixture } from '../../windows-reporter-tls.mjs';
import { body, encode, specimen } from './sample.mjs';

test('readiness rejects changing profile getters without reading them or claiming a lease', async t => {
  const fixture = await reporterTlsFixture(t);
  await fixture.start();
  const ownership = fixture.openState();
  const binding = fixture.binding('pc1', 'system');
  const candidate = fixture.candidate('service');
  const revision = ownership.setOwner(binding, null, candidate);
  assert.ok(revision);
  fixture.watch(binding.id);
  const { id, generation } = binding;
  const report = { ...body, id, generation, sequence: 1 };
  const run = (input, lease) => runDurableWindowsReporter({
    ownership, binding, candidate, revision, url: fixture.url, tls: fixture.credentials.pc1,
    signal: AbortSignal.timeout(10000), body: input, lease,
    readiness: encode({ ...specimen, id, generation, sampledAt: Date.now() }),
  });
  const desktopBuild = {
    schemaVersion: 1, os: body.os, version: body.version, profile: 'full',
    terminalExcluded: false, microphoneExcluded: false,
  };
  let reads = 0;
  let calls = 0;
  const lease = () => { calls++; throw new Error('Unexpected lease'); };
  const trap = () => { reads++; throw new Error('Unexpected read'); };
  for (const input of [
    { ...report, desktopBuild: {
      ...desktopBuild, get profile() { return ++reads <= 2 ? 'full' : 'controller'; },
    } },
    { ...report, get desktopBuild() { return trap(); } },
    { ...report, desktopBuild: new Proxy(desktopBuild, { get: trap, getPrototypeOf: trap }) },
    { ...report, desktopBuild: Object.assign(Object.create({}), desktopBuild) },
    { ...report, features: { profile: 'full', modules: { get terminal() { return trap(); } } } },
    { ...report, preflight: { ...body.preflight, get install() { return trap(); } } },
  ]) {
    await assert.rejects(run(input, lease), { message: 'Invalid Windows readiness' });
    assert.equal(reads, 0);
    assert.equal(calls, 0);
  }
  assert.equal(fixture.sequence(), 0);
  assert.equal(fixture.currentWatch(id).state, 'waiting');
  assert.deepEqual(await run({ ...report, desktopBuild }), { state: 'accepted' });
  assert.deepEqual(fixture.history(id), [1]);
});
