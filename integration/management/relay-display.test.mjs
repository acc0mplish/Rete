import assert from 'node:assert/strict';
import test from 'node:test';
import { compareDisplay } from './tests/relay-display/summarize.mjs';

const sizes = [16384, 262144];
const measurement = 'linux-gtk-tls-443';

function reports() {
  const samples = () => sizes.map((size, index) => ({
    screenBytes: size, inputBytes: size, roundTripMs: [2, 4][index],
  }));
  // Match the JSON emitted by carrier_baseline.rs, including the repeated generation 2.
  const reconnect = () => ({
    generation: 2,
    signalConnectMs: 4,
    cycleMs: 13,
    counts: { accepted: 2, stale: 2, invalid: 0 },
    samples: samples(),
    refusals: ['stale', 'stale'],
  });
  return [{
    carrier: 'quic',
    syntheticResponseDelayMs: 0,
    versionRefusal: { server: 11, client: 10 },
    initial: {
      generation: 1,
      signalConnectMs: 2,
      counts: { accepted: 2, stale: 0, invalid: 1 },
      samples: samples(),
      refusals: ['invalid'],
    },
    reconnects: Array.from({ length: 3 }, reconnect),
  }, {
    measurement,
    udp: { observation: 'udp-loopback-policy-denied', stage: 'send', code: 'EPERM' },
    cycles: [3, 0, 1, 2].map((target, index) => ({
      generation: index + 1,
      connectionMs: 5 + index,
      cycleMs: 30 + index,
      stale: index === 0 ? [] : [index, index],
      samples: samples().map((sample) => ({
        ...sample,
        roundTripMs: sample.roundTripMs * (index + 1),
        screenTarget: target,
        inputTarget: target,
      })),
    })),
  }];
}

test('rolls up the Rust report and restricted GTK report independently', () => {
  const [quic, gtk] = reports();
  const original = JSON.stringify([quic, gtk]);
  const comparison = compareDisplay(quic, gtk);
  assert.equal(JSON.stringify([quic, gtk]), original);
  assert.equal(comparison.quic.roundTripMs.total, 24);
  assert.equal(comparison.quic.connectionMs.total, 14);
  assert.equal(comparison.quic.reconnectCycleMs.total, 39);
  assert.deepEqual(comparison.quic.connections.map((cycle) => cycle.generation), [1, 2, 2, 2]);
  assert.equal(comparison.quic.connections[0].cycleMs, null);

  const display = comparison[measurement];
  assert.deepEqual(display.roundTripMs, { count: 8, total: 60, mean: 7.5, min: 2, max: 16 });
  assert.deepEqual(display.connections.map((cycle) => cycle.generation), [1, 2, 3, 4]);
  assert.equal(display.connectionMs.total, 26);
  assert.equal(display.reconnectCycleMs.total, 96);
  assert.deepEqual(display.bySize.map((size) => size.roundTripMs.total), [20, 40]);
  for (const [side, elapsed] of [[comparison.quic, 24], [display, 60]]) {
    assert.equal(side.screenBytes, 1114112);
    assert.equal(side.inputBytes, 1114112);
    assert.equal(side.payloadBytesPerSecond.bidirectional, 2228224000 / elapsed);
    for (const [index, slice] of side.bySize.entries()) {
      assert.equal(slice.sizeBytes, sizes[index]);
      assert.equal(slice.roundTripMs.count, 4);
      assert.equal(slice.screenBytes, sizes[index] * 4);
      const rate = sizes[index] * 4000 / slice.roundTripMs.total;
      assert.deepEqual(slice.payloadBytesPerSecond, { screen: rate, input: rate, bidirectional: rate * 2 });
    }
  }
});

test('accepts a UDP bind policy denial', () => {
  const [quic, gtk] = reports();
  gtk.udp.stage = 'bind';
  gtk.udp.code = 'EACCES';
  assert.equal(compareDisplay(quic, gtk)[measurement].roundTripMs.count, 8);
});

const tampering = [
  ['QUIC carrier', (q) => { q.carrier = 'tls'; }],
  ['QUIC delay', (q) => { q.syntheticResponseDelayMs = 10; }],
  ['QUIC missing version refusal', (q) => { delete q.versionRefusal; }],
  ['QUIC equal versions', (q) => { q.versionRefusal.server = 10; }],
  ['QUIC unrelated version pair', (q) => { q.versionRefusal = { client: 12, server: 13 }; }],
  ['QUIC generation drift', (q) => { q.reconnects[1].generation = 3; }],
  ['QUIC missing reconnect', (q) => { q.reconnects.pop(); }],
  ['QUIC stale counter', (q) => { q.reconnects[0].counts.stale = 1; }],
  ['QUIC stale refusal', (q) => { q.reconnects[2].refusals[1] = 'invalid'; }],
  ['QUIC missing initial invalid refusal', (q) => { q.initial.refusals = []; }],
  ['QUIC accepted counter', (q) => { q.initial.counts.accepted = 3; }],
  ['QUIC wrong input bytes', (q) => { q.initial.samples[0].inputBytes -= 1; }],
  ['QUIC short reconnect cycle', (q) => { q.reconnects[0].cycleMs = 9; }],
  ['wrong measurement', (_q, g) => { g.measurement = 'tls'; }],
  ['UDP success', (_q, g) => { g.udp.observation = 'sent'; }],
  ['UDP timeout', (_q, g) => { g.udp.code = 'ETIMEDOUT'; }],
  ['UDP invalid stage', (_q, g) => { g.udp.stage = 'receive'; }],
  ['UDP missing stage', (_q, g) => { delete g.udp.stage; }],
  ['initial stale claim', (_q, g) => { g.cycles[0].stale = [1, 1]; }],
  ['mixed stale predecessors', (_q, g) => { g.cycles[2].stale = [2, 1]; }],
  ['reused stale predecessor', (_q, g) => { g.cycles[3].stale = [1, 1]; }],
  ['missing stale refusal', (_q, g) => { g.cycles[3].stale.pop(); }],
  ['repeated generation', (_q, g) => { g.cycles[2].generation = 2; }],
  ['missing cycle', (_q, g) => { g.cycles.pop(); }],
  ['size order', (_q, g) => { g.cycles[0].samples.reverse(); }],
  ['missing sample', (_q, g) => { g.cycles[2].samples.pop(); }],
  ['sparse sample array', (_q, g) => { delete g.cycles[0].samples[0]; }],
  ['wrong screen bytes', (_q, g) => { g.cycles[0].samples[0].screenBytes += 1; }],
  ['missing screen proof', (_q, g) => { delete g.cycles[0].samples[0].screenTarget; }],
  ['same wrong target', (_q, g) => { Object.assign(g.cycles[0].samples[0], { screenTarget: 2, inputTarget: 2 }); }],
  ['input target mismatch', (_q, g) => { g.cycles[0].samples[0].inputTarget = 1; }],
  ['fabricated proof field', (_q, g) => { g.cycles[0].samples[0].proof = 'OK'; }],
  ['zero round trip', (_q, g) => { g.cycles[0].samples[0].roundTripMs = 0; }],
  ['negative connection time', (_q, g) => { g.cycles[0].connectionMs = -1; }],
  ['NaN round trip', (_q, g) => { g.cycles[0].samples[1].roundTripMs = NaN; }],
  ['string timing', (_q, g) => { g.cycles[0].samples[1].roundTripMs = '4'; }],
  ['infinite cycle time', (_q, g) => { g.cycles[0].cycleMs = Infinity; }],
  ['short GTK cycle', (_q, g) => { g.cycles[0].cycleMs = 10; }],
  ['cycle arithmetic overflow', (_q, g) => {
    g.cycles[0].cycleMs = Number.MAX_VALUE;
    for (const sample of g.cycles[0].samples) sample.roundTripMs = Number.MAX_VALUE;
  }],
  ['connection rollup overflow', (q) => {
    for (const cycle of q.reconnects) cycle.signalConnectMs = cycle.cycleMs = Number.MAX_VALUE;
  }],
  ['reconnect rollup overflow', (q) => {
    for (const cycle of q.reconnects) cycle.cycleMs = Number.MAX_VALUE;
  }],
  ['per-size throughput overflow', (_q, g) => {
    for (const cycle of g.cycles) cycle.samples[0].roundTripMs = Number.MIN_VALUE;
  }],
];

for (const [label, tamper] of tampering) {
  test(`rejects ${label}`, () => {
    const pair = reports();
    tamper(...pair);
    assert.throws(() => compareDisplay(...pair), { name: 'AssertionError' });
  });
}
