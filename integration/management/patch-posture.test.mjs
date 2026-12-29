import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createPatchPosture } from './registry/patch-posture.mjs'

const request = {
  organizationId: 'fixture-org', scopeRevision: 'fixture-scope', approvalRevision: 'fixture-approval',
  deviceId: 'fixture-device', productId: 'fixture-product',
}
const snapshot = {
  deviceId: request.deviceId, generation: 2, observedAt: 999,
  software: [{ productId: request.productId, version: '1.2' }],
  os: 'linux', arch: 'x64', memoryBand: '8-to-16-gib',
}
const baseline = {
  productId: request.productId, approvalRevision: request.approvalRevision,
  approved: true, versions: ['1.2.0', '1.1.0'],
}
const record = {
  ...request, siteId: 'fixture-site', allowed: true, generation: 2, snapshot, baseline,
  allowedProducts: new Set([request.productId, 'fixture-product-two']),
  evidence: {
    deviceId: request.deviceId, productId: request.productId, approvalRevision: request.approvalRevision,
    generation: 2, version: '1.2', observedAt: 999,
    failure: 'verification-failed', recheckRequired: true, rebootDeferred: true, activity: 'idle',
  },
}
const allowed = new Set(['fixture-site'])

function fixture(lookupScoped) {
  return createPatchPosture({
    scope: principal => ({
      admin: principal === 'fixture-admin', organizationId: request.organizationId, revision: request.scopeRevision,
      allowed,
    }),
    lookupScoped,
    now: () => 1000,
    maxAgeMs: 100,
  })
}

const compare = (overrides = {}) => fixture(() => ({ ...record, ...overrides }))('fixture-admin', request)

test('only exact authorized scope and target identifiers reach the trusted lookup', () => {
  const read = fixture(input => {
    assert.deepEqual(input, {
      organizationId: request.organizationId, scopeRevision: request.scopeRevision,
      deviceId: request.deviceId, productId: request.productId, allowed,
    })
    return record
  })
  assert.equal(read('fixture-admin', request).status, 'noncompliant')
  const unreachable = fixture(() => assert.fail('unauthorized lookup'))
  assert.throws(() => unreachable('fixture-viewer', request), { status: 403 })
  for (const change of [{ organizationId: 'fixture-other' }, { scopeRevision: 'fixture-old' }]) {
    assert.throws(() => unreachable('fixture-admin', { ...request, ...change }), { status: 403 })
  }
  assert.throws(() => unreachable('fixture-admin', { ...request, snapshot }), { status: 400 })
  assert.throws(() => unreachable('fixture-admin', { ...request, productId: 'real-product' }), { status: 400 })
  assert.throws(() => compare({ organizationId: 'fixture-other' }), { status: 404 })
  assert.throws(() => compare({ siteId: 'fixture-other' }), { status: 404 })
  assert.throws(() => compare({ deviceId: 'fixture-other' }), { status: 404 })
  assert.throws(() => compare({ approvalRevision: 'fixture-new' }), { status: 409 })
})

test('version membership is exact and operational observations remain independent', () => {
  const result = compare()
  assert.equal(result.reason, 'version-not-approved')
  assert.equal(result.failure, 'verification-failed')
  assert.equal(result.recheck, 'required')
  assert.equal(result.reboot, 'deferred')
  assert.equal(result.activity, 'idle')
  const matching = compare({ baseline: { ...baseline, versions: ['2.0', '1.2'] } })
  assert.equal(matching.reason, 'approved-version')
  assert.equal(matching.failure, 'verification-failed')
  assert.equal(matching.reboot, 'deferred')
})

test('uncertain inputs expose neither versions nor operational evidence', () => {
  const { memoryBand: omitted, ...incomplete } = snapshot
  for (const [overrides, reason] of [
    [{ allowed: false }, 'not-allowed'],
    [{ allowed: undefined }, 'not-allowed'],
    [{ baseline: { ...baseline, approved: false } }, 'baseline-unapproved'],
    [{ baseline: { ...baseline, versions: [] } }, 'baseline-unapproved'],
    [{ baseline: { ...baseline, productId: 'fixture-product-two' } }, 'baseline-unapproved'],
    [{ baseline: { ...baseline, approvalRevision: 'fixture-old' } }, 'baseline-unapproved'],
    [{ baseline: { ...baseline, versions: ['1.2', '1.2.00'] } }, 'baseline-unapproved'],
    [{ snapshot: { ...snapshot, arch: 'x86_64' } }, 'invalid-report'],
    [{ snapshot: { ...snapshot, memoryBand: '8-16-gib' } }, 'invalid-report'],
    [{ snapshot: { ...snapshot, software: [{ productId: request.productId, version: '1.2.00' }] } }, 'invalid-report'],
    [{ allowedProducts: new Set() }, 'invalid-report'],
    [{ snapshot: null }, 'not-reported'],
    [{ snapshot: { ...snapshot, software: [{ productId: 'fixture-product-two', version: '1.2.0' }] } }, 'not-reported'],
    [{ snapshot: { ...snapshot, generation: 1 } }, 'generation-mismatch'],
    [{ snapshot: { ...snapshot, observedAt: 900 } }, 'stale-report'],
    [{ snapshot: { ...snapshot, observedAt: 1001 } }, 'invalid-report'],
    [{ snapshot: { ...snapshot, observedAt: '999' } }, 'invalid-report'],
    [{ snapshot: { ...snapshot, arch: 'unknown' } }, 'invalid-report'],
    [{ snapshot: { ...snapshot, os: 'unknown' } }, 'invalid-report'],
    [{ snapshot: { ...snapshot, memoryBand: 'unknown' } }, 'invalid-report'],
    [{ snapshot: { ...snapshot, extra: true } }, 'invalid-report'],
    [{ snapshot: { ...snapshot, software: [...snapshot.software, ...snapshot.software] } }, 'invalid-report'],
    [{ snapshot: incomplete }, 'invalid-report'],
  ]) {
    assert.deepEqual(compare(overrides), {
      ...request, status: 'unknown', reason, version: null, observedAt: null,
      failure: null, recheck: 'unknown', reboot: 'unknown', activity: 'unknown',
    })
  }
  assert.equal(compare({ snapshot: { ...snapshot, observedAt: 901 } }).status, 'noncompliant')
})
