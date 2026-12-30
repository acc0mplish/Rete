import assert from 'node:assert/strict';
import { test } from 'node:test';
import { summarize } from './summarize.mjs';

function report(carrier, handshakeUs = 1000, bytes = 100) {
  return {
    carrier, schemaVersion: 2, onlyLoopback: true,
    udp: carrier === 'quic' ? 'available' : 'blocked',
    corpusSha256: 'a'.repeat(64),
    generations: Array.from({ length: 4 }, (_, index) => ({
      generation: index + 1, connectUs: 500, handshakeUs,
      handshakeBytes: [bytes, bytes, bytes],
      rounds: [64, 256].map((side) => ({
        side, screenBytes: 55, inputBytes: 46, elapsedUs: 2000,
      })),
    })),
  };
}

test('handshake bounds are inclusive and independent of round goodput', () => {
  const { quic, tls443 } = summarize(report('quic', 1, 1), report('tls443', 120000000, 32768));
  assert.equal(quic.meanHandshakeMs, 0.001);
  assert.equal(tls443.meanHandshakeMs, 120000);
  assert.equal(quic.handshakeBytes, 12);
  assert.equal(tls443.handshakeBytes, 393216);
  assert.equal(quic.goodputMBps, 808 / 16000);
  assert.equal(tls443.goodputMBps, 808 / 16000);
});

test('rejects missing or malformed handshake metadata for either carrier', async (t) => {
  const cases = [
    ['missing time', (g) => { delete g.handshakeUs; }],
    ['missing lengths', (g) => { delete g.handshakeBytes; }],
    ['lengths as object', (g) => { g.handshakeBytes = { 0: 1, 1: 2, 2: 3 }; }],
    ['missing confirm', (g) => { g.handshakeBytes.pop(); }],
    ['extra step', (g) => { g.handshakeBytes.push(4); }],
    ['extra metadata', (g) => { g.handshakeBytes.packet = 'synthetic-secret-marker'; }],
  ];
  for (const [index, step] of ['init', 'reply', 'confirm'].entries()) {
    cases.push([`sparse ${step}`, (g) => { delete g.handshakeBytes[index]; }]);
    for (const value of [0, -1, 32769, 1.5, '9', null, true, NaN, Infinity]) {
      cases.push([`${step} ${typeof value} ${value}`, (g) => { g.handshakeBytes[index] = value; }]);
    }
  }
  for (const value of [0, -1, 120000001, 1.5, '9', null, true, NaN, Infinity]) {
    cases.push([`time ${typeof value} ${value}`, (g) => { g.handshakeUs = value; }]);
  }
  for (const [label, change] of cases) {
    await t.test(label, () => {
      for (const [index, carrier] of ['quic', 'tls443'].entries()) {
        const reports = [report('quic'), report('tls443')];
        change(reports[index].generations[3]);
        assert.throws(() => summarize(...reports), {
          message: new RegExp(`^${carrier} report: (unexpected fields|expected 3 entries|missing entry|invalid integer)$`),
        });
      }
    });
  }
});

test('rejects V1 reports in either argument, including pairs of V1 reports', () => {
  function legacy(carrier) {
    const value = report(carrier);
    value.schemaVersion = 1;
    for (const generation of value.generations) {
      delete generation.handshakeUs;
      delete generation.handshakeBytes;
    }
    return value;
  }
  for (const [quic, tls, carrier] of [
    [legacy('quic'), report('tls443'), 'quic'],
    [report('quic'), legacy('tls443'), 'tls443'],
    [legacy('quic'), legacy('tls443'), 'quic'],
  ]) {
    assert.throws(() => summarize(quic, tls), { message: `${carrier} report: unexpected schema version` });
  }
});
