import assert from 'node:assert/strict';
import test from 'node:test';
import { compareCarrierReports } from './tests/relay-carrier-comparison.mjs';
import { runRestrictedCarrierLab } from './tests/relay-carrier-lab.mjs';

function fixtureReports() {
  function cycle(quic, generation) {
    const initial = generation === 1;
    return {
      generation,
      ...(quic ? { signalConnectMs: 2 } : { tlsConnectMs: 2, admissionMs: 1 }),
      samples: [16384, 262144].map((size) => ({
        screenBytes: size, inputBytes: size, roundTripMs: quic ? 1 : 12,
      })),
      refusals: initial
        ? (quic ? ['invalid'] : ['trust', 'hostname', 'version', 'policy', 'invalid'])
        : ['stale', 'stale'],
      counts: { accepted: 2, stale: initial ? 0 : 2, invalid: initial ? 1 : 0 },
      ...(initial ? {} : { cycleMs: 40 }),
    };
  }
  function report(quic) {
    return {
      initial: cycle(quic, 1),
      reconnects: Array.from({ length: 3 }, () => cycle(quic, 2)),
    };
  }
  return [
    { ...report(true), carrier: 'quic', syntheticResponseDelayMs: 0, versionRefusal: { client: 2, server: 3 } },
    report(false),
    {
      ...report(false),
      measurement: 'linux-offline-loopback-tls-443',
      udp: { observation: 'udp-loopback-policy-denied', stage: 'bind', code: 'EPERM' },
    },
  ];
}

test('compares restricted fixture payloads and raw elapsed sums', () => {
  const result = compareCarrierReports(...fixtureReports());
  assert.deepEqual(result.restrictedTls.totals, result.tls.totals);
  assert.deepEqual(result.elapsed, {
    localQuic: { connectionMs: 8, acceptedRoundTripMs: 8, reconnectCycleMs: 120 },
    localTls: { connectionMs: 12, acceptedRoundTripMs: 96, reconnectCycleMs: 120 },
    restrictedLoopbackTls443: { connectionMs: 12, acceptedRoundTripMs: 96, reconnectCycleMs: 120 },
  });
});

test('rejects reports without a policy denial and all observed reconnect refusals', () => {
  const [quic, tls, restricted] = fixtureReports();
  assert.throws(() => compareCarrierReports(quic, tls, { ...restricted, udp: undefined }));
  assert.throws(() => compareCarrierReports(quic, tls, {
    ...restricted, udp: { ...restricted.udp, code: 'ETIMEDOUT' },
  }));
  restricted.reconnects[2].refusals.pop();
  assert.throws(() => compareCarrierReports(quic, tls, restricted));
});

test('observes UDP policy denial before measuring fixed TLS 443 traffic', {
  skip: process.env.RETE_RELAY_RESTRICTED_LAB !== '1',
}, async () => {
  const report = await runRestrictedCarrierLab();
  assert.equal(report.measurement, 'linux-offline-loopback-tls-443');
  assert.equal(report.udp.observation, 'udp-loopback-policy-denied');
  assert.equal(report.reconnects.length, 3);
  assert.deepEqual(report.reconnects.map(({ refusals }) => refusals), Array(3).fill(['stale', 'stale']));
});
