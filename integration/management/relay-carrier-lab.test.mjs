import assert from 'node:assert/strict';
import test from 'node:test';
import { frameSizes, syntheticFrame } from './tests/relay-carrier-fixture.mjs';
import { admitFixtureConnection, respondToFixtureFrame } from './tests/relay-carrier-peer.mjs';

test('carrier lab admits only the fixed version and private policy', () => {
  assert.equal(admitFixtureConnection(1, 'synthetic-only'), 'accepted');
  assert.equal(admitFixtureConnection(2, 'synthetic-only'), 'version');
  assert.equal(admitFixtureConnection(1, 'denied'), 'policy');
});

for (const size of frameSizes) {
  test(`carrier lab checks fixed ${size} byte bodies and refuses prior samples`, async () => {
    const previous = syntheticFrame('screen', 1, size);
    const current = syntheticFrame('screen', 2, size);
    assert.equal(current.length, size);
    assert.deepEqual(current, syntheticFrame('screen', 2, size));
    assert.notDeepEqual(current, previous);
    assert.deepEqual(await respondToFixtureFrame(previous, 2, size), { status: 'stale' });
    assert.deepEqual(await respondToFixtureFrame(current, 2, size), {
      status: 'accepted', frame: syntheticFrame('input', 2, size),
    });
    current[current.length - 1] ^= 1;
    assert.deepEqual(await respondToFixtureFrame(current, 2, size), { status: 'invalid' });
  });
}

test('carrier lab measures loopback TLS and refuses unauthorized or stale samples', {
  skip: process.env.RETE_RELAY_CARRIER_LAB !== '1',
}, async () => {
  const { runCarrierLab } = await import('./tests/relay-carrier-lab.mjs');
  const { initial, reconnects } = await runCarrierLab();
  assert.deepEqual(initial.refusals, ['trust', 'hostname', 'version', 'policy', 'invalid']);
  assert.deepEqual(initial.counts, { accepted: 2, stale: 0, invalid: 1 });
  assert.equal(reconnects.length, 3);
  for (const reconnect of reconnects) {
    assert.deepEqual(reconnect.refusals, ['stale', 'stale']);
    assert.deepEqual(reconnect.counts, { accepted: 2, stale: 2, invalid: 0 });
    assert.ok(reconnect.cycleMs >= reconnect.tlsConnectMs);
  }
  assert.deepEqual([initial, ...reconnects].map(({ generation }) => generation), [1, 2, 3, 4]);
  for (const result of [initial, ...reconnects]) {
    assert.ok(Number.isFinite(result.tlsConnectMs) && result.tlsConnectMs >= 0);
    assert.ok(Number.isFinite(result.admissionMs) && result.admissionMs >= 0);
    assert.deepEqual(result.samples.map(({ screenBytes }) => screenBytes), frameSizes);
    assert.deepEqual(result.samples.map(({ inputBytes }) => inputBytes), frameSizes);
    for (const { roundTripMs, staleGeneration } of result.samples) {
      assert.equal(staleGeneration, result.generation === 1 ? null : result.generation - 1);
      assert.ok(Number.isFinite(roundTripMs) && roundTripMs >= 0);
    }
  }
});
