import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { frameSizes, responseLagMs } from './relay-carrier-fixture.mjs';

function exactKeys(value, keys, label) {
  assert.ok(value && typeof value === 'object' && !Array.isArray(value), label);
  assert.deepEqual(Object.keys(value).sort(), [...keys].sort(), label);
}

function timing(value, label) {
  assert.ok(Number.isFinite(value) && value >= 0, label);
  return value;
}

function summarize(report, carrier) {
  const quic = carrier === 'quic';
  const reportKeys = ['initial', 'reconnects'];
  if (quic) reportKeys.push('carrier', 'syntheticResponseDelayMs', 'versionRefusal');
  exactKeys(report, reportKeys, carrier);
  if (quic) {
    assert.equal(report.carrier, carrier);
    assert.equal(report.syntheticResponseDelayMs, 0);
    exactKeys(report.versionRefusal, ['server', 'client'], 'QUIC version refusal');
    const { server, client } = report.versionRefusal;
    assert.ok(Number.isInteger(client) && client >= 0 && client <= 65535);
    assert.equal(server, client ^ 1);
  }

  assert.ok(Array.isArray(report.reconnects));
  assert.equal(report.reconnects.length, 3);
  const cycles = [report.initial, ...report.reconnects].map((cycle, index) => {
    const initial = index === 0;
    const keys = ['generation', 'samples', 'refusals', 'counts'];
    keys.push(...(quic ? ['signalConnectMs'] : ['tlsConnectMs', 'admissionMs']));
    if (!initial) keys.push('cycleMs');
    exactKeys(cycle, keys, `${carrier} cycle ${index}`);
    assert.equal(cycle.generation, quic ? (initial ? 1 : 2) : index + 1);
    const refusals = initial
      ? (quic ? ['invalid'] : ['trust', 'hostname', 'version', 'policy', 'invalid'])
      : ['stale', 'stale'];
    assert.deepEqual(cycle.refusals, refusals);
    assert.deepEqual(cycle.counts, { accepted: 2, stale: initial ? 0 : 2, invalid: initial ? 1 : 0 });

    const connectionMs = quic
      ? timing(cycle.signalConnectMs, 'QUIC signal connect')
      : timing(cycle.tlsConnectMs, 'TLS connect') + timing(cycle.admissionMs, 'TLS admission');
    assert.ok(Array.isArray(cycle.samples));
    assert.equal(cycle.samples.length, frameSizes.length);
    let measuredMs = connectionMs;
    for (const [sampleIndex, sample] of cycle.samples.entries()) {
      const sampleKeys = ['screenBytes', 'inputBytes', 'roundTripMs'];
      if (!quic) sampleKeys.push('staleGeneration');
      exactKeys(sample, sampleKeys, 'sample');
      if (!quic) assert.equal(sample.staleGeneration, initial ? null : index);
      assert.equal(sample.screenBytes, frameSizes[sampleIndex]);
      assert.equal(sample.inputBytes, frameSizes[sampleIndex]);
      measuredMs += timing(sample.roundTripMs, 'sample round trip');
    }
    if (!initial) {
      assert.ok(timing(cycle.cycleMs, 'reconnect cycle') >= measuredMs,
        'Reconnect cycle must enclose connection and accepted round trips');
    }
    return { ...cycle, connectionMs };
  });

  const samples = cycles.flatMap((cycle) => cycle.samples);
  return {
    syntheticResponseDelayMs: quic ? 0 : responseLagMs,
    ...(quic ? { versionRefusal: report.versionRefusal } : {}),
    cycles,
    totals: {
      screenBytes: samples.reduce((total, sample) => total + sample.screenBytes, 0),
      inputBytes: samples.reduce((total, sample) => total + sample.inputBytes, 0),
      accepted: samples.length,
      stale: cycles.reduce((total, cycle) => total + cycle.counts.stale, 0),
      invalid: cycles.reduce((total, cycle) => total + cycle.counts.invalid, 0),
    },
  };
}

export function summarizeRestrictedCarrier(report) {
  exactKeys(report, ['measurement', 'udp', 'initial', 'reconnects'], 'restricted carrier');
  const { measurement, udp, ...tls } = report;
  assert.equal(measurement, 'linux-offline-loopback-tls-443');
  exactKeys(udp, ['observation', 'stage', 'code'], 'UDP policy observation');
  assert.equal(udp.observation, 'udp-loopback-policy-denied');
  assert.ok(['bind', 'send'].includes(udp.stage), 'Unknown UDP probe stage');
  assert.ok(['EACCES', 'EPERM'].includes(udp.code), 'Missing UDP policy error');
  return { measurement, udp, ...summarize(tls, 'tls') };
}

function elapsed(summary) {
  return {
    connectionMs: summary.cycles.reduce((total, cycle) => total + cycle.connectionMs, 0),
    acceptedRoundTripMs: summary.cycles.reduce((total, cycle) =>
      total + cycle.samples.reduce((sum, sample) => sum + sample.roundTripMs, 0), 0),
    reconnectCycleMs: summary.cycles.slice(1).reduce((total, cycle) => total + cycle.cycleMs, 0),
  };
}

export function compareCarrierReports(quic, tls, restricted) {
  const comparison = { quic: summarize(quic, 'quic'), tls: summarize(tls, 'tls') };
  assert.deepEqual(comparison.quic.totals, comparison.tls.totals);
  if (restricted !== undefined) {
    comparison.restrictedTls = summarizeRestrictedCarrier(restricted);
    assert.deepEqual(comparison.tls.totals, comparison.restrictedTls.totals);
    comparison.elapsed = {
      localQuic: elapsed(comparison.quic),
      localTls: elapsed(comparison.tls),
      restrictedLoopbackTls443: elapsed(comparison.restrictedTls),
    };
  }
  return comparison;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (![4, 5].includes(process.argv.length)) {
    console.error('Usage: node relay-carrier-comparison.mjs QUIC_REPORT.json TLS_REPORT.json [RESTRICTED_TLS_REPORT.json]');
    process.exitCode = 2;
  } else {
    try {
      const reports = await Promise.all(process.argv.slice(2).map(async (path) => {
        return JSON.parse(await readFile(path, 'utf8'));
      }));
      console.log(JSON.stringify(compareCarrierReports(...reports), null, 2));
    } catch (error) {
      console.error(`Carrier report comparison failed: ${error.message}`);
      process.exitCode = 1;
    }
  }
}
