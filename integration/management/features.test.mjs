import assert from 'node:assert/strict'
import test from 'node:test'
import { projectFeatures, validFeatures } from './registry/features.mjs'
import { validateReport } from './registry/validation.mjs'

const report = { id: 'pc1', generation: 1, sequence: 1, os: 'linux', version: '1.0.0' }
const features = { profile: 'full', modules: { terminal: 'available' } }

test('reports accept omitted features and all supported profiles and statuses', () => {
  assert.doesNotThrow(() => validateReport(report))
  for (const profile of ['full', 'controller', 'agent']) {
    for (const status of ['available', 'not-included', 'policy-blocked', 'permission-required']) {
      const features = { profile, modules: { terminal: status } }
      assert.equal(validFeatures(features), true)
      assert.doesNotThrow(() => validateReport({ ...report, features }))
    }
  }
  assert.equal(validFeatures({ profile: 'controller', modules: { 'core.host': 'not-applicable' } }), true)
})

test('reports reject malformed feature snapshots and unknown report fields', () => {
  for (const invalid of [
    undefined, null, [], {}, 'full',
    { ...features, extra: true }, { ...features, profile: 'other' },
    { ...features, modules: {} }, { ...features, modules: null },
    { ...features, modules: [] }, { ...features, modules: { unknown: 'available' } },
    { ...features, modules: { terminal: 'free text' } },
    { ...features, modules: { terminal: 'not-applicable' } },
    { ...features, modules: { 'core.host': 'not-applicable' } },
    { profile: 'controller', modules: { 'core.host': 'permission-required' } },
  ]) {
    assert.equal(validFeatures(invalid), false)
    assert.throws(() => validateReport({ ...report, features: invalid }), { status: 400, code: 'invalid-report' })
  }
  assert.throws(() => validateReport({ ...report, features, extra: true }), { status: 400, code: 'invalid-report' })
})

test('feature projection keeps report order independent and omits unreported modules', () => {
  const receivedAt = '2026-12-27T00:00:00.000Z'
  const observed = value => ({ kind: 'observed', value, observedAt: receivedAt })
  assert.deepEqual(projectFeatures({
    profile: 'controller',
    modules: { 'core.host': 'not-applicable', terminal: 'available' },
  }, receivedAt), {
    profile: observed('controller'),
    capabilities: [
      { id: 'terminal', label: '터미널', available: observed(true), reportedStatus: 'available' },
      { id: 'core.host', label: '호스트 기능', available: observed(false), reportedStatus: 'not-applicable' },
    ],
  })
})
