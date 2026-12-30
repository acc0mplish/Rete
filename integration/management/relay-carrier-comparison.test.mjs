import assert from 'node:assert/strict';
import test from 'node:test';
import { compareCarrierReports } from './tests/relay-carrier-comparison.mjs';

function report(carrier) {
  const quic = carrier === 'quic';
  function cycle(generation) {
    const initial = generation === 1;
    return {
      generation,
      ...(quic ? { signalConnectMs: 2 } : { tlsConnectMs: 2, admissionMs: 1 }),
      samples: [16384, 262144].map((size) => ({
        screenBytes: size, inputBytes: size, roundTripMs: quic ? 1 : 12,
        ...(quic ? {} : { staleGeneration: initial ? null : generation - 1 }),
      })),
      refusals: initial
        ? (quic ? ['invalid'] : ['trust', 'hostname', 'version', 'policy', 'invalid'])
        : ['stale', 'stale'],
      counts: { accepted: 2, stale: initial ? 0 : 2, invalid: initial ? 1 : 0 },
      ...(initial ? {} : { cycleMs: 40 }),
    };
  }
  return {
    ...(quic ? {
      carrier,
      syntheticResponseDelayMs: 0,
      versionRefusal: { client: 2, server: 3 },
    } : {}),
    initial: cycle(1),
    reconnects: [2, 3, 4].map((generation) => cycle(quic ? 2 : generation)),
  };
}

test('compares fixed transfer totals and preserves raw timing and synthetic delay', () => {
  const { quic, tls } = compareCarrierReports(report('quic'), report('tls'));
  assert.deepEqual(quic.totals, {
    screenBytes: 1114112, inputBytes: 1114112, accepted: 8, stale: 6, invalid: 1,
  });
  assert.deepEqual(tls.totals, quic.totals);
  assert.equal(quic.syntheticResponseDelayMs, 0);
  assert.equal(tls.syntheticResponseDelayMs, 10);
  assert.equal(quic.cycles[0].connectionMs, 2);
  assert.equal(tls.cycles[0].connectionMs, 3);
  assert.equal(tls.cycles[0].samples[0].roundTripMs, 12);
});

const invalidReports = {
  'missing reconnect': (quic) => quic.reconnects.pop(),
  'wrong generation': (quic) => { quic.reconnects[1].generation = 1; },
  'reused TLS generation': (_quic, tls) => { tls.reconnects[1].generation = 2; },
  'missing TLS predecessor': (_quic, tls) => { delete tls.reconnects[0].samples[1].staleGeneration; },
  'wrong TLS predecessor at the larger size': (_quic, tls) => { tls.reconnects[2].samples[1].staleGeneration = 1; },
  'TLS predecessor on initial connection': (_quic, tls) => { tls.initial.samples[0].staleGeneration = 1; },
  'unexpected QUIC predecessor field': (quic) => { quic.reconnects[0].samples[0].staleGeneration = 1; },
  'wrong byte count': (quic) => { quic.initial.samples[0].inputBytes -= 1; },
  'reordered sizes': (_quic, tls) => tls.reconnects[2].samples.reverse(),
  'missing stale refusal': (quic) => quic.reconnects[0].refusals.pop(),
  'wrong count': (_quic, tls) => { tls.initial.counts.accepted = 3; },
  'same signal version': (quic) => { quic.versionRefusal.server = quic.versionRefusal.client; },
  'unexpected delay': (quic) => { quic.syntheticResponseDelayMs = 10; },
  'non-finite timing': (quic) => { quic.initial.signalConnectMs = Infinity; },
  'negative timing': (_quic, tls) => { tls.initial.admissionMs = -1; },
  'string timing': (_quic, tls) => { tls.initial.samples[0].roundTripMs = '12'; },
  'short reconnect': (_quic, tls) => { tls.reconnects[0].cycleMs = 2; },
  'unexpected metric': (quic) => { quic.initial.admissionMs = 0; },
};

for (const [label, mutate] of Object.entries(invalidReports)) {
  test(`rejects ${label}`, () => {
    const quic = report('quic');
    const tls = report('tls');
    mutate(quic, tls);
    assert.throws(() => compareCarrierReports(quic, tls), { name: 'AssertionError' });
  });
}
