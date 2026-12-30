import { pathToFileURL } from 'node:url';
import { readReport, verifyEvidence } from '../evidence.mjs';
import { summarize } from '../summarize.mjs';

const PRESENTATION = 'xvfb-quadrants-v1';
const PHASE_US = 12_000_000;
const HANDSHAKE_US = 10_000_000;
const TRIAL_US = 120_000_000;
const CORPUS = 'f987f9424e793168ab51742934da9cb6f81068fa52c35d9f4935034000d003f2';
const V3_KEYS = ['carrier', 'schemaVersion', 'onlyLoopback', 'udp', 'corpusSha256',
  'generations', 'presentation'];

function asV2(report) {
  if (report === null || typeof report !== 'object' || Array.isArray(report) ||
      Reflect.ownKeys(report).length !== V3_KEYS.length ||
      !V3_KEYS.every((key) => Object.hasOwn(report, key)) ||
      report.schemaVersion !== 3 || report.presentation !== PRESENTATION) {
    throw new Error('invalid presentation report schema');
  }
  if (report.corpusSha256 !== CORPUS) throw new Error('unexpected presentation corpus');
  const { carrier, onlyLoopback, udp, corpusSha256, generations } = report;
  return { carrier, schemaVersion: 2, onlyLoopback, udp, corpusSha256, generations };
}

function checkTiming({ generations }) {
  // summarize checks positive integers. Rust rounds monotonic durations up to whole us.
  let totalUs = 0;
  for (const { connectUs, handshakeUs, rounds } of generations) {
    if (connectUs > PHASE_US || handshakeUs > HANDSHAKE_US) {
      throw new Error('presentation setup exceeded deadline');
    }
    totalUs += connectUs + handshakeUs;
    for (const { elapsedUs } of rounds) {
      if (elapsedUs > PHASE_US) throw new Error('presentation round exceeded deadline');
      totalUs += elapsedUs;
    }
  }
  if (totalUs > TRIAL_US) throw new Error('presentation trial exceeded deadline');
}

export function compare(tlsReport, quicReport) {
  const tls = asV2(tlsReport);
  const quic = asV2(quicReport);
  const summary = summarize(quic, tls);
  checkTiming(tls);
  checkTiming(quic);
  // The shared summary checks matching round sizes. The CLI also checks the corpus files.
  for (const { rounds } of quic.generations) {
    for (const { screenBytes, inputBytes } of rounds) {
      if (screenBytes < 53 || screenBytes > 30052 || inputBytes !== 46) {
        throw new Error('invalid presentation frame size');
      }
    }
  }
  return { schemaVersion: 3, presentation: PRESENTATION, measurement: 'application-inclusive',
    ...summary };
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  try {
    const paths = process.argv.slice(2);
    if (paths.length !== 2) throw new Error('expected two reports');
    const tls = readReport(paths[0], 'tls443');
    const quic = readReport(paths[1], 'quic');
    const summary = compare(tls, quic);
    verifyEvidence(quic, tls);
    process.stdout.write(`${JSON.stringify(summary)}\n`);
  } catch {
    process.stderr.write('Presentation comparison failed\n');
    process.exitCode = 1;
  }
}
