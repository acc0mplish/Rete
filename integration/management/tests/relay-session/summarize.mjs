import { pathToFileURL } from 'node:url';

const DIGEST = /^[0-9a-f]{64}$/;
const MAX_TIME = 120000000;
const MAX_PAYLOAD = 32768;
const SIDES = [64, 256];
const REPORT_KEYS = ['carrier', 'schemaVersion', 'onlyLoopback', 'udp', 'corpusSha256',
  'generations'];
function fail(label, reason) { throw new Error(`${label}: ${reason}`); }
function need(ok, label, reason) { if (!ok) fail(label, reason); }

function exact(value, keys, label) {
  need(value !== null && typeof value === 'object' && !Array.isArray(value),
    label, 'expected object');
  const names = Reflect.ownKeys(value);
  need(names.length === keys.length && keys.every((key) => Object.hasOwn(value, key)),
    label, 'unexpected fields');
}

function list(value, length, label) {
  need(Array.isArray(value) && value.length === length &&
    Reflect.ownKeys(value).length === length + 1, label, `expected ${length} entries`);
  for (let index = 0; index < length; index += 1) {
    need(Object.hasOwn(value, index), label, 'missing entry');
  }
  return value;
}

function positive(value, max, label) {
  need(Number.isSafeInteger(value) && value >= 1 && value <= max, label, 'invalid integer');
  return value;
}

function digest(value, label) {
  need(typeof value === 'string' && value.length === 64 && DIGEST.test(value), label, 'invalid digest');
  return value;
}

function parseReport(value, carrier, udp, label) {
  exact(value, REPORT_KEYS, label);
  need(value.carrier === carrier, label, 'unexpected carrier');
  need(value.schemaVersion === 2, label, 'unexpected schema version');
  need(value.onlyLoopback === true, label, 'isolation unverified');
  need(value.udp === udp, label, 'unexpected UDP mode');
  const corpus = digest(value.corpusSha256, label);
  const generations = list(value.generations, 4, label);
  const samples = [];
  let connect = 0, screen = 0, input = 0, elapsed = 0;
  let handshakeUs = 0, handshakeBytes = 0;
  for (let g = 0; g < 4; g += 1) {
    const generation = generations[g];
    exact(generation, ['generation', 'connectUs', 'handshakeUs', 'handshakeBytes', 'rounds'], label);
    need(generation.generation === g + 1, label, 'unexpected generation order');
    connect += positive(generation.connectUs, MAX_TIME, label);
    handshakeUs += positive(generation.handshakeUs, MAX_TIME, label);
    for (const bytes of list(generation.handshakeBytes, 3, label)) {
      handshakeBytes += positive(bytes, MAX_PAYLOAD, label);
    }
    const rounds = list(generation.rounds, 2, label);
    for (let r = 0; r < 2; r += 1) {
      const round = rounds[r];
      exact(round, ['side', 'screenBytes', 'inputBytes', 'elapsedUs'], label);
      need(round.side === SIDES[r], label, 'unexpected side order');
      const screenBytes = positive(round.screenBytes, MAX_PAYLOAD, label);
      const inputBytes = positive(round.inputBytes, MAX_PAYLOAD, label);
      elapsed += positive(round.elapsedUs, MAX_TIME, label);
      screen += screenBytes;
      input += inputBytes;
      samples.push([screenBytes, inputBytes]);
    }
  }
  return { corpus, samples, connect, handshakeUs, handshakeBytes, screen, input, elapsed };
}

function metrics(parsed) {
  return {
    connections: 4, reconnects: 3, roundTrips: 8,
    screenBytes: parsed.screen, inputBytes: parsed.input,
    meanConnectMs: parsed.connect / 4000,
    meanHandshakeMs: parsed.handshakeUs / 4000,
    handshakeBytes: parsed.handshakeBytes,
    meanRoundTripMs: parsed.elapsed / 8000,
    goodputMBps: (parsed.screen + parsed.input) / parsed.elapsed,
  };
}

export function summarize(quicReport, tlsReport) {
  const quic = parseReport(quicReport, 'quic', 'available', 'quic report');
  const tls = parseReport(tlsReport, 'tls443', 'blocked', 'tls443 report');
  need(quic.corpus === tls.corpus, 'corpus', 'report digest mismatch');
  for (let index = 0; index < quic.samples.length; index += 1) {
    need(quic.samples[index][0] === tls.samples[index][0], 'samples', 'screen bytes differ');
    need(quic.samples[index][1] === tls.samples[index][1], 'samples', 'input bytes differ');
  }
  return { corpusSha256: quic.corpus, quic: metrics(quic), tls443: metrics(tls) };
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  try {
    const paths = process.argv.slice(2);
    need(paths.length === 2, 'usage', 'expected two JSON files');
    const { readReport, verifyEvidence } = await import('./evidence.mjs').catch(() => {
      fail('CLI', 'evidence validator unavailable');
    });
    const quic = readReport(paths[0], 'quic');
    const tls = readReport(paths[1], 'tls443');
    const summary = summarize(quic, tls);
    verifyEvidence(quic, tls);
    console.log(JSON.stringify(summary));
  } catch (error) {
    console.error(error instanceof Error ? error.message : 'invalid input');
    process.exitCode = 1;
  }
}
