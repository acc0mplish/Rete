import assert from 'node:assert/strict';
import { test } from 'node:test';
import { summarize } from './tests/relay-session/summarize.mjs';
import './tests/relay-session/evidence.test.mjs';
import './tests/relay-session/handshake.test.mjs';

const HASH = '0123456789abcdef'.repeat(4);
const OTHER_HASH = 'fedcba9876543210'.repeat(4);
const SIDES = [64, 256];
const QUIC_CONNECT_US = [10000, 20000, 30000, 40000];
const TLS_CONNECT_US = [20000, 40000, 60000, 80000];
const QUIC_ELAPSED_US = [50000, 60000, 70000, 80000, 90000, 100000, 110000, 80000];
const TLS_ELAPSED_US = [100000, 120000, 140000, 160000, 180000, 200000, 180000, 200000];
const SAMPLE_BYTES = [
  [[6000, 3000], [31000, 16000]],
  [[7000, 4000], [32000, 17000]],
  [[9000, 4000], [31500, 17000]],
  [[8000, 5000], [31500, 18000]],
];
function report(carrier) {
  const quic = carrier === 'quic';
  const connect = quic ? QUIC_CONNECT_US : TLS_CONNECT_US;
  const elapsed = quic ? QUIC_ELAPSED_US : TLS_ELAPSED_US;
  return {
    carrier, schemaVersion: 2, onlyLoopback: true,
    udp: quic ? 'available' : 'blocked',
    corpusSha256: HASH,
    generations: SAMPLE_BYTES.map((rounds, generation) => ({
      generation: generation + 1,
      connectUs: connect[generation],
      handshakeUs: (generation + 1) * (quic ? 1000 : 2000),
      handshakeBytes: [101 + generation, quic ? 200 : 201, 52],
      rounds: rounds.map(([screenBytes, inputBytes], round) => ({
        side: SIDES[round],
        screenBytes,
        inputBytes,
        elapsedUs: elapsed[generation * 2 + round],
      })),
    })),
  };
}
function pair() { return [report('quic'), report('tls443')]; }
function rejects(change, label) {
  const [quic, tls] = pair();
  change(quic, tls);
  let caught;
  assert.throws(() => summarize(quic, tls), (error) => (caught = error) instanceof Error, label);
  return caught;
}
function rejectsEach(change) { rejects((quic, tls) => { change(quic); change(tls); }); }
function limitReport(carrier, us, bytes) {
  const value = report(carrier);
  for (const generation of value.generations) for (const round of generation.rounds) {
    generation.connectUs = us;
    Object.assign(round, { screenBytes: bytes, inputBytes: bytes, elapsedUs: us });
  }
  return value;
}
function setEvery(value, field, replacement) {
  for (const generation of value.generations) {
    if (field === 'connectUs') generation.connectUs = replacement;
    else for (const round of generation.rounds) round[field] = replacement;
  }
}
test('nominal synthetic reports produce exact sums and rates', () => {
  const [quic, tls] = pair();
  assert.deepEqual(summarize(quic, tls), {
    corpusSha256: HASH,
    quic: { connections: 4, reconnects: 3, roundTrips: 8, screenBytes: 156000, inputBytes: 84000,
      meanConnectMs: 25, meanHandshakeMs: 2.5, handshakeBytes: 1418,
      meanRoundTripMs: 80, goodputMBps: 0.375 },
    tls443: { connections: 4, reconnects: 3, roundTrips: 8, screenBytes: 156000, inputBytes: 84000,
      meanConnectMs: 50, meanHandshakeMs: 5, handshakeBytes: 1422,
      meanRoundTripMs: 160, goodputMBps: 0.1875 },
  });
});
test('accepts inclusive lower and upper time and byte limits', () => {
  for (const [us, bytes] of [[1, 1], [120000000, 32768]]) {
    const result = summarize(limitReport('quic', us, bytes), limitReport('tls443', us, bytes));
    const expected = {
      connections: 4, reconnects: 3, roundTrips: 8,
      screenBytes: 8 * bytes, inputBytes: 8 * bytes,
      meanConnectMs: 4 * us / 4000, meanRoundTripMs: 8 * us / 8000,
      goodputMBps: (8 * bytes + 8 * bytes) / (8 * us),
    };
    assert.deepEqual(result.quic, { ...expected, meanHandshakeMs: 2.5, handshakeBytes: 1418 });
    assert.deepEqual(result.tls443, { ...expected, meanHandshakeMs: 5, handshakeBytes: 1422 });
    assert.equal(result.corpusSha256, HASH);
  }
});
test('rejects invalid time and byte-count values', async (t) => {
  const groups = [
    [['connectUs', 'elapsedUs'], [0, -1, 120000001, 40000.5, '10000', Number.NaN, true]],
    [['screenBytes', 'inputBytes'], [0, -1, 32769, 4000.5, '4000', Number.NaN, true]],
  ];
  for (const [fields, values] of groups) {
    for (const field of fields) for (const value of values) {
      await t.test(`${field} ${typeof value} ${String(value)}`, () => rejectsEach((r) => setEvery(r, field, value)));
    }
  }
});
test('rejects incomplete, duplicate, or out-of-order generations and rounds', async (t) => {
  const cases = [
    ['three generations', (r) => r.generations.pop()],
    ['five generations', (r) => { r.generations.push({ ...r.generations[3], generation: 5 }); }],
    ['duplicate generation', (r) => { r.generations[2].generation = 2; }],
    ['unsorted generations', (r) => r.generations.reverse()],
    ['generation zero', (r) => { r.generations[0].generation = 0; }],
    ['generation above four', (r) => { r.generations[3].generation = 5; }],
    ['missing round', (r) => r.generations[3].rounds.pop()],
    ['extra round', (r) => { r.generations[0].rounds.push({ ...r.generations[0].rounds[1] }); }],
    ['reversed round order', (r) => r.generations[2].rounds.reverse()],
    ['duplicate side', (r) => { r.generations[1].rounds[1].side = 64; }],
    ['unknown side', (r) => { r.generations[0].rounds[0].side = 128; }],
    ['string side', (r) => { r.generations[0].rounds[0].side = '64'; }],
    ['string generation', (r) => { r.generations[0].generation = '1'; }],
  ];
  for (const [label, change] of cases) await t.test(label, () => rejectsEach(change));
});
test('rejects wrong transport roles, UDP modes, isolation, or version', async (t) => {
  const cases = [
    ['QUIC report labelled TLS 443', (q, s) => { q.carrier = 'tls443'; }],
    ['TLS 443 report labelled QUIC', (q, s) => { s.carrier = 'quic'; }],
    ['unknown carrier', (q, s) => { q.carrier = 'tls'; }],
    ['QUIC run with UDP blocked', (q, s) => { q.udp = 'blocked'; }],
    ['TLS 443 run with UDP available', (q, s) => { s.udp = 'available'; }],
    ['unknown UDP mode', (q, s) => { q.udp = 'unknown'; }],
    ['loopback not verified', (q, s) => { q.onlyLoopback = false; }],
    ['loopback numeric', (q, s) => { s.onlyLoopback = 1; }],
    ['schema version one', (q, s) => { q.schemaVersion = 1; }],
    ['schema version string', (q, s) => { s.schemaVersion = '2'; }],
  ];
  for (const [label, change] of cases) await t.test(label, () => rejects(change));
  assert.throws(() => summarize(report('tls443'), report('quic')), Error, 'swapped report arguments');
});
test('rejects missing, extra, or malformed report fields', async (t) => {
  const cases = [
    ['missing top-level field', (q, s) => { delete s.udp; }],
    ['missing generation field', (q, s) => { delete s.generations[1].connectUs; }],
    ['missing round field', (q, s) => { delete q.generations[0].rounds[0].elapsedUs; }],
    ['extra generation field', (q, s) => { q.generations[0].extra = true; }],
    ['extra round field', (q, s) => { s.generations[0].rounds[0].extra = true; }],
    ['generations not array', (q, s) => { q.generations = {}; }],
    ['generation null', (q, s) => { s.generations[1] = null; }],
    ['rounds not array', (q, s) => { s.generations[1].rounds = {}; }],
    ['round is array', (q, s) => { q.generations[1].rounds[0] = []; }],
  ];
  for (const [label, change] of cases) await t.test(label, () => rejects(change));
  assert.throws(() => summarize(null, report('tls443')), Error);
  assert.throws(() => summarize(report('quic'), []), Error);
});
test('rejects malformed or mismatched report corpus hashes', async (t) => {
  const malformed = [
    ['uppercase hex', (r) => { r.corpusSha256 = HASH.toUpperCase(); }],
    ['short hash', (r) => { r.corpusSha256 = HASH.slice(1); }],
    ['long hash', (r) => { r.corpusSha256 = `${HASH}0`; }],
    ['non-hex character', (r) => { r.corpusSha256 = `${HASH.slice(1)}g`; }],
  ];
  for (const [label, change] of malformed) await t.test(label, () => rejectsEach(change));
  await t.test('different report hashes', () => {
    rejects((quic, tls) => { tls.corpusSha256 = OTHER_HASH; });
  });
});
test('rejects differing corresponding screen or input byte counts', () => {
  for (const field of ['screenBytes', 'inputBytes']) for (let g = 0; g < 4; g += 1) for (let r = 0; r < 2; r += 1) {
    const label = `${field} differs at generation ${g + 1} side ${SIDES[r]}`;
    rejects((quic, tls) => {
      const changed = (g + r) % 2 === 0 ? tls : quic;
      changed.generations[g].rounds[r][field] += 1;
    }, label);
  }
});
test('rejects extra secret fields without echoing their values', () => {
  const marker = 'synthetic-secret-marker';
  const error = rejects((quic) => { quic.secret = marker; });
  assert.ok(!error.message.includes(marker));
});
