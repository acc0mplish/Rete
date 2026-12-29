import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  CODEC_CHOICES, CODEC_FAILURE_CATEGORIES, createCodecReport, isCodecFixtureId, projectCodecEvidence,
} from './codec-report.mjs'

function fixture(overrides = {}) {
  const deviceId = 'test-codec-a'
  const device = {
    deviceId, organizationId: 'test-org', groupId: 'test-group', bindingId: 'test-binding',
    generation: 2, management: 'managed', lifecycle: 'active', reportingEnabled: true,
    codecConsent: true, consentRevision: 1, policy: 'allow', moduleDecision: 'Allow', ...overrides,
  }
  const reporter = {
    deviceId, organizationId: 'test-org', bindingId: 'test-binding', generation: 2,
    consentRevision: 1, permissions: { codecReport: true },
  }
  const access = {
    actorId: 'test-admin', role: 'admin', permissions: { codecRead: true },
    organizationId: 'test-org', groups: new Set(['test-group']), scopeRevision: 4,
  }
  const events = []
  let mode = 'save'
  const registry = createCodecReport({
    readDevice: id => id === deviceId || id === 'test-codec-b' ? (id === deviceId ? { ...device }
      : { ...device, deviceId: id, bindingId: 'test-binding-b' }) : null,
    resolveReporter: session => session === 'test-reporter-session' ? structuredClone(reporter) : null,
    resolveAdmin: session => session === 'test-admin-session' ? structuredClone(access) : null,
    audit: event => {
      if (typeof mode === 'function') mode(event)
      if (mode === 'throw') throw new Error('test-audit-failure')
      if (mode === 'unconfirmed') return undefined
      events.push(event)
      return true
    },
  })
  const evidence = { deviceId, generation: 2, observedAt: 1_800_000_000_000,
    codec: 'av1', supported: true, failureCategory: null }
  return {
    device, reporter, access, events, registry, evidence,
    setMode: value => { mode = value },
    report: (sequence = 1, next = evidence) => registry.report('test-reporter-session', { sequence, evidence: next }),
    read: (id = deviceId) => registry.readCodecReport('test-admin-session', id),
  }
}
test('declarations reuse the canonical codecs and allow only bounded failure categories', () => {
  assert.deepEqual(CODEC_CHOICES, ['av1', 'h265', 'h264', 'av1High', 'riv'])
  assert.ok(CODEC_FAILURE_CATEGORIES.includes('decoderMissing'))
  for (const id of ['test-codec-a', 'fixture-codec-a']) assert.equal(isCodecFixtureId(id), true)
  for (const id of ['live-codec-a', 'test-', 'test-codec/a', 'test-codec-a ', null]) {
    assert.equal(isCodecFixtureId(id), false)
  }
})
test('projection allowlists evidence and keeps only synthetic enum values', () => {
  const f = fixture()
  assert.deepEqual(projectCodecEvidence(f.evidence, f.device, f.reporter), f.evidence)
  const unsupported = { ...f.evidence, codec: 'h265', supported: false, failureCategory: 'hostMissing' }
  assert.deepEqual(projectCodecEvidence(unsupported, f.device, f.reporter), unsupported)
  for (const invalid of [
    null, { ...f.evidence, video: 'test-frame' }, { ...f.evidence, hardwareModel: 'test-model' },
    { ...f.evidence, systemInfo: 'test-system' }, { ...f.evidence, path: '/test/path' },
    { ...f.evidence, address: 'test-address' }, { ...f.evidence, note: 'free text' },
    { ...f.evidence, codec: 'vp9' }, { ...f.evidence, codec: 'AV1' },
    { ...f.evidence, supported: 'true' }, { ...f.evidence, supported: false, failureCategory: 'freeText' },
    { ...f.evidence, failureCategory: 'decoderMissing' }, { ...f.evidence, observedAt: -1 },
    { ...f.evidence, observedAt: '2026-01-01' }, { ...f.evidence, generation: 1 },
    { ...f.evidence, deviceId: 'test-codec-b' }, { ...f.evidence, codec: undefined },
  ]) assert.equal(projectCodecEvidence(invalid, f.device, f.reporter), null)
})
test('two devices report and read distinct support without unreported confusion', () => {
  const f = fixture()
  assert.deepEqual(f.read(), { scopeRevision: 4, deviceId: 'test-codec-a', generation: 2, evidence: null })
  assert.equal(f.report(1).status, 'accepted')
  assert.deepEqual(f.read().evidence, { codec: 'av1', supported: true, failureCategory: null })
  const unsupported = { ...f.evidence, deviceId: 'test-codec-b', codec: 'h265', supported: false,
    failureCategory: 'decoderMissing' }
  f.reporter.deviceId = 'test-codec-b'
  f.reporter.bindingId = 'test-binding-b'
  assert.equal(f.report(1, unsupported).status, 'accepted')
  assert.deepEqual(f.registry.readCodecReport('test-admin-session', 'test-codec-b').evidence, {
    codec: 'h265', supported: false, failureCategory: 'decoderMissing',
  })
  assert.equal(f.events.some(event => 'codec' in event || 'evidence' in event), false)
  f.read().evidence.codec = 'riv'
  assert.equal(f.read().evidence.codec, 'av1')
})
test('only the latest evidence for the current generation is kept', () => {
  const f = fixture()
  assert.equal(f.report(5, { ...f.evidence, observedAt: 2000 }).status, 'accepted')
  assert.equal(f.report(6, { ...f.evidence, observedAt: 1000 }).status, 'rejected')
  assert.equal(f.report(5, { ...f.evidence, codec: 'h264' }).status, 'rejected')
  assert.equal(f.report(4, { ...f.evidence, codec: 'h264' }).status, 'rejected')
  assert.equal(f.report(6, { ...f.evidence, generation: 1 }).status, 'rejected')
  assert.equal(f.report(6, { ...f.evidence, extra: 'free text' }).status, 'rejected')
  assert.equal(f.read().evidence.codec, 'av1')
  f.device.generation = 3
  f.reporter.generation = 3
  f.registry.reconcileDevice('test-codec-a')
  assert.deepEqual(f.read(), { scopeRevision: 4, deviceId: 'test-codec-a', generation: 3, evidence: null })
  assert.equal(f.report(1, { ...f.evidence, generation: 3, codec: 'h264' }).status, 'accepted')
  assert.deepEqual(f.read().evidence, { codec: 'h264', supported: true, failureCategory: null })
})
test('denial erases evidence while preserving the binding sequence until consent changes', () => {
  for (const deny of [
    f => f.registry.reconcileDevice(f.device.deviceId),
    f => assert.throws(f.read, { status: 403 }),
    f => assert.throws(() => f.report(10), { status: 403 }),
  ]) {
    const f = fixture()
    assert.equal(f.report(9).status, 'accepted')
    f.device.policy = 'deny'
    deny(f)
    f.device.policy = 'allow'
    assert.equal(f.read().evidence, null)
    assert.equal(f.report(10, { ...f.evidence, observedAt: 1000 }).status, 'rejected')
    for (const sequence of [8, 9]) assert.equal(f.report(sequence).status, 'rejected')
    assert.equal(f.read().evidence, null)
    assert.equal(f.report(10).status, 'accepted')
    f.device.consentRevision = f.reporter.consentRevision = 2
    assert.equal(f.report(1).status, 'accepted')
  }
})
test('lookup rejects personal, foreign, revoked, retired and reused identifiers', () => {
  for (const overrides of [
    { management: 'personal' }, { lifecycle: 'retired' }, { reportingEnabled: false },
    { codecConsent: false }, { identifierReused: true }, { reused: true },
    { policy: 'deny' }, { moduleDecision: 'Deny' }, { organizationId: 'test-other-org' },
  ]) {
    const f = fixture(overrides)
    assert.throws(f.read, { status: 403 })
  }
  const f = fixture()
  f.report()
  f.access.groups.delete('test-group')
  assert.throws(f.read, { status: 403 })
  f.access.groups.add('test-group')
  f.access.permissions = {}
  assert.throws(f.read, { status: 403 })
  f.access.permissions = { codecRead: true }
  f.access.role = 'viewer'
  assert.throws(f.read, { status: 403 })
  f.access.role = 'admin'
  assert.throws(() => f.registry.readCodecReport('test-admin-session', 'live-device'), { status: 400 })
  const b = fixture()
  assert.throws(() => b.registry.readCodecReport('test-admin-session', 'test-missing'), { status: 403 })
  assert.equal(b.report(1, { ...b.evidence, path: '/test/path' }).status, 'rejected')
  assert.deepEqual(b.read().evidence, null)
})
test('reporting requires current trusted identity and acknowledgement of audit', () => {
  const f = fixture()
  f.reporter.permissions = {}
  assert.throws(() => f.report(), { status: 403 })
  f.reporter.permissions = { codecReport: true }
  for (const changes of [
    { organizationId: 'test-other-org' }, { bindingId: 'test-old-binding' },
    { generation: 1 }, { consentRevision: 2 },
  ]) {
    Object.assign(f.reporter, changes)
    assert.throws(() => f.report(), { status: 403 })
    Object.assign(f.reporter, { organizationId: 'test-org', bindingId: 'test-binding',
      generation: 2, consentRevision: 1 })
  }
  for (const mode of ['throw', 'unconfirmed']) {
    f.setMode(mode)
    assert.throws(() => f.report(), { status: 503 })
  }
  f.setMode('save')
  assert.deepEqual(f.read().evidence, null)
  assert.equal(f.report().status, 'accepted')
  for (const mode of ['throw', 'unconfirmed']) {
    f.setMode(mode)
    assert.throws(f.read, { status: 503 })
  }
  f.setMode('save')
  assert.deepEqual(f.read().evidence, { codec: 'av1', supported: true, failureCategory: null })
  assert.ok(f.events.some(event => event.action === 'detail' && event.outcome === 'prepared' && event.proposedCount === 1))
})
test('audit serializes conflicting same-device reports and releases on failure', () => {
  const f = fixture()
  const newer = () => f.report(2, { ...f.evidence, codec: 'h264' })
  f.setMode(() => {
    f.setMode('save')
    newer()
  })
  assert.throws(() => f.report(1), { status: 503 })
  assert.equal(f.read().evidence, null)
  f.setMode(() => { f.setMode('save'); assert.throws(newer, { status: 503 }) })
  assert.equal(f.report(1).status, 'accepted')
  assert.equal(newer().status, 'accepted')
  assert.equal(f.report(1).status, 'rejected')
  assert.equal(f.read().evidence.codec, 'h264')
})
test('detail intent cannot authorize stale reads or successful receipts after reentry', () => {
  for (const revoke of [
    f => { f.access.permissions.codecRead = false },
    f => f.access.groups.clear(), f => f.access.scopeRevision++,
    f => { f.access.actorId = 'test-another' },
    f => f.device.generation++, f => f.device.consentRevision++,
    f => { f.device.policy = 'deny' },
  ]) {
    const f = fixture()
    f.report()
    f.setMode(() => {
      f.setMode('save')
      assert.throws(f.read, { status: 503 })
      revoke(f)
    })
    assert.throws(f.read, { status: 403 })
    const receipt = { action: 'detail', organizationId: 'test-org', actorId: 'test-admin' }
    assert.deepEqual(f.events.slice(2), [
      { ...receipt, phase: 'intent' },
      { ...receipt, phase: 'result', outcome: 'rejected', returnedCount: 0 },
    ])
  }
})

for (const phase of ['intent', 'result']) {
  test('report checks fresh grants after ' + phase, () => {
    for (const revoke of [
      f => { f.reporter.permissions.codecReport = false },
      f => { f.device.codecConsent = false },
      f => { f.device.policy = 'deny' },
    ]) {
      const f = fixture()
      f.setMode(event => { if (event.phase === phase) revoke(f) })
      assert.throws(() => f.report(), { status: 403 })
      assert.ok(f.events.every(event => event.outcome !== 'accepted'))
      f.setMode('save')
      f.device.policy = 'allow'
      f.device.codecConsent = f.reporter.permissions.codecReport = true
      assert.equal(f.read().evidence, null)
      assert.equal(f.report().status, 'accepted')
    }
  })
}
test('detail result callback cannot publish a disclosure after revocation', () => {
  for (const revoke of [
    f => { f.access.permissions.codecRead = false },
    f => f.access.groups.clear(),
    f => { f.device.codecConsent = false },
    f => { f.device.policy = 'deny' },
  ]) {
    const f = fixture()
    f.report()
    f.setMode(event => { if (event.phase === 'result') revoke(f) })
    assert.throws(f.read, { status: 403 })
    assert.ok(f.events.every(event => event.outcome !== 'accepted' && !event.returnedCount))
  }
})

test('proxy fields are consumed once and never poison the sequence fence', () => {
  const f = fixture()
  const once = (value, seen = new Set()) => new Proxy(value, {
    get: (target, key) => seen.has(key) ? Infinity : (seen.add(key), target[key]),
  })
  const input = once({ sequence: 1, evidence: once(f.evidence) })
  assert.equal(f.registry.report('test-reporter-session', input).status, 'accepted')
  assert.equal(f.read().evidence.codec, 'av1')
  assert.equal(f.report(2).status, 'accepted')
})
