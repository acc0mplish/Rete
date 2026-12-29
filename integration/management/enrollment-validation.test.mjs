import assert from 'node:assert/strict'
import test from 'node:test'
import { approveAndProve, enrollmentFixture, forbidden, operator } from './enrollment-fleet-fixture.mjs'
import { assertCode } from './enrollment-fleet.mjs'

const stale = { status: 409, code: 'stale-enrollment-code' }

test('approval and actor-bound proof are required before issuing a code', t => {
  const { entries: [entry], registry } = enrollmentFixture(t, 1)
  const { id } = entry.asset
  const pending = registry.enrollmentReview(operator, id)
  const unverified = { revision: pending.revision, verifiedAt: new Date().toISOString() }
  assert.equal(pending.state, 'pending')
  assert.throws(() => registry.issueEnrollmentCode(operator, id, unverified), stale)

  const binding = approveAndProve(registry, entry)
  assert.throws(() => registry.issueEnrollmentCode(operator, id, {
    ...binding, verifiedAt: new Date(Date.parse(binding.verifiedAt) - 1).toISOString(),
  }), stale)
  const receipt = registry.issueEnrollmentCode(operator, id, binding)
  assertCode(receipt)
  assert.throws(() => registry.issueEnrollmentCode(operator, id, binding), stale)
  assert.deepEqual(registry.checkEnrollmentCode(entry.check(receipt)), { consumed: true })
  assert.throws(() => registry.checkEnrollmentCode(entry.check(receipt)), forbidden)
  assert.throws(() => registry.report(entry.device.fingerprint, entry.report), forbidden)
  assert.equal(registry.onboarding(operator, new URLSearchParams({ stage: 'planned' })).total, 1)
})

test('a code expires exactly ten minutes after issuance with elapsed time simulated', t => {
  const { registry, entries } = enrollmentFixture(t, 2, { clock: Date.UTC(2026, 0, 1) })
  const distinctCodes = new Set()
  const cases = entries.map(entry => {
    const receipt = registry.issueEnrollmentCode(operator, entry.asset.id, approveAndProve(registry, entry))
    assertCode(receipt, distinctCodes)
    return { check: entry.check(receipt), expiresAt: Date.parse(receipt.expiresAt) }
  })

  t.mock.timers.setTime(cases[0].expiresAt - 1)
  assert.deepEqual(registry.checkEnrollmentCode(cases[0].check), { consumed: true })
  t.mock.timers.setTime(cases[1].expiresAt)
  assert.throws(() => registry.checkEnrollmentCode(cases[1].check), forbidden)
})
