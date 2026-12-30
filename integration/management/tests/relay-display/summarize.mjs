import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';

const sizes = [16384, 262144];
const measurement = 'linux-gtk-tls-443';

function fields(value, keys, label) {
  assert.ok(value !== null && typeof value === 'object' && !Array.isArray(value),
    `${label}: expected object`);
  assert.deepEqual(Object.keys(value).sort(), keys.split(' ').sort(), `${label}: fields`);
}

function entries(value, length, label) {
  assert.ok(Array.isArray(value) && value.length === length, `${label}: expected ${length} items`);
  for (let index = 0; index < length; index += 1) {
    assert.ok(Object.hasOwn(value, index), `${label}: missing item ${index}`);
  }
  return value;
}

function positive(value, label) {
  assert.ok(Number.isFinite(value) && value > 0, `${label}: expected finite positive number`);
  return value;
}

function distribution(values, label) {
  const total = positive(values.reduce((sum, value) => sum + value, 0), label);
  return {
    count: values.length,
    total,
    mean: positive(total / values.length, label),
    min: Math.min(...values),
    max: Math.max(...values),
  };
}

function validateSamples(cycle, generation, gtk, label) {
  const samples = entries(cycle.samples, sizes.length, label);
  for (const [index, size] of sizes.entries()) {
    const sample = samples[index];
    fields(sample, gtk
      ? 'screenBytes inputBytes roundTripMs screenTarget inputTarget'
      : 'screenBytes inputBytes roundTripMs', label);
    assert.equal(sample.screenBytes, size, `${label}: screen bytes at sample ${index}`);
    assert.equal(sample.inputBytes, size, `${label}: input bytes at sample ${index}`);
    positive(sample.roundTripMs, `${label}: roundTripMs`);
    if (gtk) {
      // Byte 4 of the fixed input frame: index * 31 + direction * 17 + generation * 13.
      const target = ((4 * 31 + 2 * 17 + generation * 13) & 255) % 4;
      assert.equal(sample.screenTarget, target, `${label}: GTK screen target`);
      assert.equal(sample.inputTarget, target, `${label}: GTK input target`);
    }
  }
  return samples;
}

function cycleTime(cycle, connectionMs, samples, label) {
  const measured = positive(connectionMs + samples[0].roundTripMs + samples[1].roundTripMs,
    `${label}: measured intervals`);
  const total = positive(cycle.cycleMs, `${label}: cycleMs`);
  // Allow rounding when adding separately measured floating-point intervals.
  assert.ok(total >= measured || measured - total <= measured * Number.EPSILON * 2,
    `${label}: cycleMs shorter than connection and round trips`);
  return total;
}

function quicCycles(report) {
  fields(report, 'carrier syntheticResponseDelayMs versionRefusal initial reconnects', 'QUIC');
  assert.equal(report.carrier, 'quic');
  assert.equal(report.syntheticResponseDelayMs, 0);
  fields(report.versionRefusal, 'server client', 'QUIC version refusal');
  // SIGNAL_VERSION and SIGNAL_VERSION ^ 1 in the captured Rust baseline.
  assert.equal(report.versionRefusal.client, 10, 'QUIC version refusal: client');
  assert.equal(report.versionRefusal.server, 11, 'QUIC version refusal: server');

  return [report.initial, ...entries(report.reconnects, 3, 'QUIC reconnects')].map((cycle, index) => {
    const initial = index === 0;
    const label = `QUIC connection ${index + 1}`;
    const generation = initial ? 1 : 2;
    fields(cycle, 'generation signalConnectMs counts samples refusals' + (initial ? '' : ' cycleMs'), label);
    assert.equal(cycle.generation, generation, `${label}: generation`);
    fields(cycle.counts, 'accepted stale invalid', label);
    assert.equal(cycle.counts.accepted, 2, `${label}: accepted count`);
    assert.equal(cycle.counts.stale, initial ? 0 : 2, `${label}: stale count`);
    assert.equal(cycle.counts.invalid, initial ? 1 : 0, `${label}: invalid count`);
    assert.deepEqual(cycle.refusals, initial ? ['invalid'] : ['stale', 'stale'], `${label}: refusals`);
    const samples = validateSamples(cycle, generation, false, label);
    const connectionMs = positive(cycle.signalConnectMs, `${label}: signalConnectMs`);
    const cycleMs = initial ? null : cycleTime(cycle, connectionMs, samples, label);
    return { generation, samples, connectionMs, cycleMs };
  });
}

function gtkCycles(report) {
  fields(report, 'measurement udp cycles', 'TLS GTK');
  assert.equal(report.measurement, measurement);
  fields(report.udp, 'observation stage code', 'TLS GTK UDP');
  assert.equal(report.udp.observation, 'udp-loopback-policy-denied');
  assert.ok(['bind', 'send'].includes(report.udp.stage), 'TLS GTK UDP: unexpected stage');
  assert.ok(['EACCES', 'EPERM'].includes(report.udp.code), 'TLS GTK UDP: expected policy errno');

  return entries(report.cycles, 4, 'TLS GTK cycles').map((cycle, index) => {
    const generation = index + 1;
    const label = `TLS GTK generation ${generation}`;
    fields(cycle, 'generation connectionMs cycleMs stale samples', label);
    assert.equal(cycle.generation, generation, `${label}: generation`);
    assert.deepEqual(cycle.stale, index === 0 ? [] : [index, index], `${label}: stale predecessors`);
    const samples = validateSamples(cycle, generation, true, label);
    const connectionMs = positive(cycle.connectionMs, `${label}: connectionMs`);
    const cycleMs = cycleTime(cycle, connectionMs, samples, label);
    return { generation, samples, connectionMs, cycleMs };
  });
}

function payloadRollup(samples) {
  const roundTripMs = distribution(samples.map((sample) => sample.roundTripMs), 'round-trip rollup');
  const screenBytes = samples.reduce((sum, sample) => sum + sample.screenBytes, 0);
  const inputBytes = samples.reduce((sum, sample) => sum + sample.inputBytes, 0);
  const bytesPerSecond = (bytes) => positive(bytes * 1000 / roundTripMs.total, 'payload throughput');
  return {
    screenBytes,
    inputBytes,
    roundTripMs,
    payloadBytesPerSecond: {
      screen: bytesPerSecond(screenBytes),
      input: bytesPerSecond(inputBytes),
      bidirectional: bytesPerSecond(screenBytes + inputBytes),
    },
  };
}

function summarize(cycles) {
  const connections = cycles.map(({ generation, connectionMs, cycleMs }) =>
    ({ generation, connectionMs, cycleMs }));
  return {
    ...payloadRollup(cycles.flatMap((cycle) => cycle.samples)),
    bySize: sizes.map((sizeBytes, index) => ({
      sizeBytes,
      ...payloadRollup(cycles.map((cycle) => cycle.samples[index])),
    })),
    connections,
    connectionMs: distribution(connections.map((item) => item.connectionMs), 'connection rollup'),
    reconnectCycleMs: distribution(connections.slice(1).map((item) => item.cycleMs), 'reconnect rollup'),
  };
}

export function compareDisplay(quic, report) {
  const baseline = quicCycles(quic);
  const display = gtkCycles(report);
  return { quic: summarize(baseline), [measurement]: summarize(display) };
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  try {
    const paths = process.argv.slice(2);
    if (paths.length !== 2) throw new Error('Usage: node summarize.mjs QUIC.json TLS-GTK.json');
    const [quic, report] = await Promise.all(paths.map(async (path) =>
      JSON.parse(await readFile(path, 'utf8'))));
    console.log(JSON.stringify(compareDisplay(quic, report), null, 2));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
