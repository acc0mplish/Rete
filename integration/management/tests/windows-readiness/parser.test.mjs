import assert from 'node:assert/strict';
import { closeSync, fstatSync, openSync, readSync } from 'node:fs';
import { test } from 'node:test';
import { validReport } from '../../registry/validation.mjs';
import { parseWindowsReadiness } from '../../windows-readiness.mjs';
import { binding, body, checks, encode, sampledAt, specimen } from './sample.mjs';
import './ownership.test.mjs';

function parse(sample, owner = binding, report = body, now = sampledAt) {
  return parseWindowsReadiness(sample, owner, report, now);
}

function reject(sample, owner, report, now) {
  assert.throws(() => parse(sample, owner, report, now), { constructor: Error });
}

test('Windows readiness merges only install and service while retaining measured preflight', () => {
  for (const [install, service] of [
    ['system', 'running'], ['system', 'stopped'], ['system', 'unknown'], ['user', 'not-applicable'],
  ]) {
    const owner = { ...binding, scope: install };
    const raw = encode({ ...specimen, checks: { ...checks, install, service } });
    assert.deepEqual(parse(raw, owner), { ...body.preflight, install, service });
  }

  const known = {
    ...body.preflight, install: 'system', service: 'running', tray: 'stopped', session: 'signed-out',
  };
  const report = Object.freeze({ ...body, preflight: Object.freeze(known) });
  const raw = encode({ ...specimen, checks: { ...checks, service: 'unknown' } });
  assert.deepEqual(parse(raw, binding, report), known);
});

test('Windows readiness binds each optional build claim to the full specimen', () => {
  const raw = encode(specimen);
  const desktopBuild = {
    schemaVersion: 1, os: body.os, version: body.version, profile: 'full',
    terminalExcluded: false, microphoneExcluded: false,
  };
  const frontendBuild = { profile: 'full', terminal: true, clipboard: false };
  const features = { profile: 'full', modules: { terminal: 'available' } };
  for (const [key, claim] of Object.entries({ desktopBuild, frontendBuild, features })) {
    assert.deepEqual(parse(raw, binding, { ...body, [key]: claim }), { ...body.preflight, ...checks });
    for (const profile of ['agent', 'controller']) {
      const report = { ...body, [key]: { ...claim, profile } };
      assert.ok(validReport({ ...report, sequence: 1 }));
      reject(raw, binding, report);
    }
    for (const malformed of [null, undefined, { profile: 'full' }, { ...claim, extra: true }]) {
      reject(raw, binding, { ...body, [key]: malformed });
    }
  }
  for (const changed of [{ os: 'linux' }, { version: '0.0.0-other' }, { terminalExcluded: 0 }]) {
    reject(raw, binding, { ...body, desktopBuild: { ...desktopBuild, ...changed } });
  }
  reject(raw, binding, { ...body, desktopBuild, frontendBuild });
});

test('Windows readiness timestamp accepts the inclusive 45-second boundary', () => {
  const raw = encode(specimen);
  assert.deepEqual(parse(raw, binding, body, sampledAt + 45000), { ...body.preflight, ...checks });
  reject(raw, binding, body, sampledAt + 45001);
  reject(raw, binding, body, sampledAt - 1);
});

test('Windows readiness rejects ambiguous wire data', () => {
  const raw = encode(specimen);
  const json = raw.toString('utf8');
  for (const invalid of [
    json, raw.subarray(0, -1), Buffer.concat([raw, raw]), Buffer.concat([raw, Buffer.from('\n')]),
    Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), raw]),
    Buffer.from(json.replace('"full"', '"full\r"')),
    Buffer.from(json.replace('"schemaVersion":1', '"schemaVersion":1,"schemaVersion":1')),
    Buffer.from(json.replace('"service":"running"', '"service":"running","serv\\u0069ce":"running"')),
    Buffer.concat([raw.subarray(0, -2), Buffer.from([0xff]), raw.subarray(-2)]),
    Buffer.from(' '.repeat(65536) + json),
  ]) reject(invalid);
});

test('Windows readiness rejects invalid schema, scope and conflicting preflight', () => {
  const raw = encode(specimen);
  for (const changed of [
    { schemaVersion: 2 }, { id: 'pc2' }, { generation: 2 }, { generation: '1' },
    { os: 'macos' }, { profile: 'lite' }, { version: '0.0.0-other' },
    { sampledAt: sampledAt + 0.5 }, { extra: true }, { version: undefined }, { checks: null },
  ]) reject(encode({ ...specimen, ...changed }));
  for (const changed of [
    { install: 'user' }, { service: 'missing' }, { service: undefined }, { tray: 'running' },
    { session: 'active' }, { extra: false },
    { install: 'unknown', service: 'unknown' },
  ]) reject(encode({ ...specimen, checks: { ...checks, ...changed } }));
  for (const owner of [
    null, { ...binding, generation: 0 }, { ...binding, scope: 'unknown' }, { ...binding, scope: 'user' },
    { ...binding, id: 'pc2' }, { ...binding, id: 'unsafe/id' },
  ]) reject(raw, owner);
  for (const changed of [
    { id: 'pc2' }, { generation: 2 }, { os: 'linux' }, { version: '0.0.0-other' },
    { preflight: undefined }, { preflight: { ...body.preflight, requiredMiB: 0 } },
    { preflight: { ...body.preflight, install: 'user', service: 'not-applicable' } },
    { preflight: { ...body.preflight, install: 'system', service: 'stopped' } },
  ]) reject(raw, binding, { ...body, ...changed });

  const unknown = encode({ ...specimen, checks: { ...checks, install: 'unknown', service: 'unknown' } });
  reject(unknown, binding, {
    ...body, preflight: { ...body.preflight, ...checks },
  });
});

const fixture = process.env.RETE_WINDOWS_READINESS_FIXTURE;
test('Rust CLI specimen matches the Windows readiness contract at fixed time', { skip: fixture === undefined }, () => {
  assert.ok(fixture);
  const fd = openSync(fixture, 'r');
  let raw;
  try {
    const info = fstatSync(fd);
    assert.ok(info.isFile() && info.size > 0 && info.size <= 4096, 'Invalid synthetic fixture file');
    raw = Buffer.alloc(info.size);
    assert.equal(readSync(fd, raw), info.size);
    assert.equal(readSync(fd, Buffer.alloc(1)), 0, 'Synthetic fixture grew during read');
  } finally {
    closeSync(fd);
  }
  const expected = { ...body.preflight, ...checks };
  assert.deepEqual(parse(raw), expected);
  assert.deepEqual(parse(encode(specimen)), expected);
  assert.deepEqual(JSON.parse(raw.toString('utf8')), specimen);
});
