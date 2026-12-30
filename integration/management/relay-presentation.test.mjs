import assert from 'node:assert/strict';
import { test } from 'node:test';
import { compare } from './tests/relay-session/presentation/compare.mjs';

const CORPUS = 'f987f9424e793168ab51742934da9cb6f81068fa52c35d9f4935034000d003f2';

function report(carrier) {
  const quic = carrier === 'quic';
  const multiplier = quic ? 1 : 2;
  return {
    carrier, schemaVersion: 3, presentation: 'xvfb-quadrants-v1', onlyLoopback: true,
    udp: quic ? 'available' : 'blocked', corpusSha256: CORPUS,
    generations: [1, 2, 3, 4].map((generation) => ({
      generation, connectUs: 1000 * multiplier * generation,
      handshakeUs: 2000 * multiplier * generation,
      handshakeBytes: [100, 200 + multiplier, 52],
      rounds: [64, 256].map((side) => ({
        side, screenBytes: side + 52, inputBytes: 46,
        elapsedUs: 1000 * multiplier * side / 64,
      })),
    })),
  };
}

const pair = () => [report('tls443'), report('quic')];

test('compares eight ordered presentation rounds with application-inclusive timing', () => {
  assert.deepEqual(compare(...pair()), {
    schemaVersion: 3, presentation: 'xvfb-quadrants-v1', measurement: 'application-inclusive',
    corpusSha256: CORPUS,
    tls443: { connections: 4, reconnects: 3, roundTrips: 8, screenBytes: 1696, inputBytes: 368,
      meanConnectMs: 5, meanHandshakeMs: 10, handshakeBytes: 1416,
      meanRoundTripMs: 5, goodputMBps: 2064 / 40000 },
    quic: { connections: 4, reconnects: 3, roundTrips: 8, screenBytes: 1696, inputBytes: 368,
      meanConnectMs: 2.5, meanHandshakeMs: 5, handshakeBytes: 1412,
      meanRoundTripMs: 2.5, goodputMBps: 2064 / 20000 },
  });
});

for (const index of [0, 1]) {
  const carrier = index === 0 ? 'tls443' : 'quic';
  for (const [key, limit] of [
    ['connectUs', 12_000_000], ['handshakeUs', 10_000_000], ['elapsedUs', 12_000_000],
  ]) {
    test(`${carrier} accepts the rounded ${key} limit and rejects one more microsecond`, () => {
      const reports = pair();
      const generation = reports[index].generations.at(-1);
      const item = key === 'elapsedUs' ? generation.rounds.at(-1) : generation;
      item[key] = limit;
      assert.doesNotThrow(() => compare(...reports));
      item[key] += 1;
      assert.throws(() => compare(...reports), /exceeded deadline/);
    });
  }

  test(`${carrier} counts setup and both rounds across generations in its own trial`, () => {
    const reports = pair();
    for (const { generations } of reports) {
      for (const generation of generations) {
        generation.connectUs = 8_000_000;
        generation.handshakeUs = 6_000_000;
        for (const round of generation.rounds) round.elapsedUs = 8_000_000;
      }
    }
    assert.doesNotThrow(() => compare(...reports));
    reports[index].generations.at(-1).rounds.at(-1).elapsedUs += 1;
    assert.throws(() => compare(...reports), /trial exceeded deadline/);
  });
}

test('rejects V2 pairs and V2 mixed with V3 in either role', () => {
  function legacy(value) {
    const { presentation, ...rest } = value;
    return { ...rest, schemaVersion: 2 };
  }
  const [tls, quic] = pair();
  assert.throws(() => compare(legacy(tls), quic));
  assert.throws(() => compare(tls, legacy(quic)));
  assert.throws(() => compare(legacy(tls), legacy(quic)));
});

test('rejects swapped carrier roles and untrusted corpus even if reports agree', () => {
  const [tls, quic] = pair();
  assert.throws(() => compare(quic, tls));
  tls.corpusSha256 = '0'.repeat(64);
  assert.throws(() => compare(tls, quic));
  quic.corpusSha256 = tls.corpusSha256;
  assert.throws(() => compare(tls, quic));
});

const cases = [
  ['wrong presentation', (r) => { r.presentation = 'isolated-v1'; }],
  ['string version', (r) => { r.schemaVersion = '3'; }],
  ['missing field', (r) => { delete r.presentation; }],
  ['extra top-level field', (r) => { r.state = 'approved'; }],
  ['invalid isolation state', (r) => { r.onlyLoopback = false; }],
  ['invalid UDP mode', (r) => { r.udp = 'available'; }],
  ['incorrect generation order', (r) => r.generations.reverse()],
  ['duplicate generation', (r) => { r.generations[1].generation = 1; }],
  ['missing generation', (r) => r.generations.pop()],
  ['incorrect side order', (r) => r.generations[0].rounds.reverse()],
  ['extra round', (r) => r.generations[0].rounds.push(r.generations[0].rounds[0])],
  ['extra round field', (r) => { r.generations[0].rounds[0].presented = true; }],
  ['missing handshake packet', (r) => r.generations[0].handshakeBytes.pop()],
  ['invalid handshake packet length', (r) => { r.generations[0].handshakeBytes[0] = 32769; }],
  ['zero connect time', (r) => { r.generations[0].connectUs = 0; }],
  ['invalid handshake time', (r) => { r.generations[0].handshakeUs = '10'; }],
  ['excessive round time', (r) => { r.generations[0].rounds[0].elapsedUs = 120000001; }],
  ['fractional round time', (r) => { r.generations[0].rounds[0].elapsedUs = 1.5; }],
  ['screen length mismatch', (r) => { r.generations[3].rounds[1].screenBytes += 1; }],
  ['input length mismatch', (r) => { r.generations[3].rounds[1].inputBytes += 1; }],
];

for (const [label, mutate] of cases) {
  test(`rejects ${label}`, () => {
    const [tls, quic] = pair();
    mutate(tls);
    assert.throws(() => compare(tls, quic));
  });
}

test('rejects matching invalid frame sizes', () => {
  for (const fields of [{ screenBytes: 52 }, { screenBytes: 30053 }, { inputBytes: 45 }]) {
    const reports = pair();
    for (const value of reports) Object.assign(value.generations[0].rounds[0], fields);
    assert.throws(() => compare(...reports), /invalid presentation frame size/);
  }
});
