import assert from 'node:assert/strict'
import test from 'node:test'
import {
  expiresAt, first, next, payloads, record, reportBody, second, setupBoundary,
} from './tests/trust-boundary.mjs'
import { forbidden, iso, read, rollout, row, unavailable, viewer } from './tests/trust-rollout-fixture.mjs'

const invalidReport = { status: 400, code: 'invalid-report' }
const receipt = host => ({
  organizationId: next.organizationId, deviceId: host.id,
  generation: host.generation, revision: next.revision,
})

test('organization key retirement preserves relay evidence and isolates replacement receipts', t => {
  const f = setupBoundary(t)
  const submit = (registry, host, sequence, config, keyId = config.targetKeyId) => {
    const body = reportBody(host, sequence, config.revision, keyId)
    assert.deepEqual(registry.report(host.fingerprint, body, expiresAt), { accepted: true })
  }
  const relayState = () => f.query(`
    SELECT i.id, i.generation, i.fingerprint, r.pool, r.status, c.expires_at
    FROM installation i
    JOIN assignment a ON a.id = i.id AND a.generation = i.generation
    JOIN relay_observation r ON r.binding = a.binding
    JOIN report_certificate c ON c.binding = a.binding
    ORDER BY i.id
  `)
  f.open(rollout)
  const baseline = f.openChecked(rollout)
  assert.throws(() => baseline.report(second.fingerprint, reportBody(first, 1, rollout.revision,
    rollout.targetKeyId), expiresAt), forbidden)
  submit(baseline, first, 1, rollout, rollout.previousKeyId)
  submit(baseline, second, 1, rollout)
  assert.deepEqual(read(baseline).items, [row(first, 'previous', iso()), row(second, 'target', iso())])
  const relayBefore = relayState()
  assert.deepEqual(relayBefore, [
    { id: first.id, generation: 1, fingerprint: first.fingerprint, pool: 20, status: 'ok', expires_at: expiresAt },
    { id: second.id, generation: 1, fingerprint: second.fingerprint, pool: 21, status: 'failed', expires_at: expiresAt },
  ])

  f.open(next)
  f.advanceCheckpoint()
  assert.throws(() => f.openChecked(rollout), unavailable)
  const registry = f.openChecked()
  assert.throws(() => read(baseline), unavailable)
  const rotation = f.rotation()
  assert.equal(rotation.status().active, false)

  const body = reportBody(first, 2, next.revision, next.targetKeyId)
  for (const [field, value] of Object.entries(payloads)) {
    assert.throws(() => registry.report(first.fingerprint, { ...body, [field]: value }, expiresAt), invalidReport)
    for (const observation of ['trustObservation', 'relayObservation']) {
      assert.throws(() => registry.report(first.fingerprint, {
        ...body, [observation]: { ...body[observation], [field]: value },
      }, expiresAt), invalidReport)
    }
  }
  submit(registry, first, 2, next)
  submit(registry, second, 2, next, next.previousKeyId)
  assert.deepEqual(read(registry).items, [row(first, 'target', iso()), row(second, 'previous', iso())])
  assert.throws(() => read(registry, '', viewer), forbidden)
  assert.throws(rotation.revoke, unavailable)
  assert.deepEqual(f.ledger(), { revocations: [], confirmations: [] })
  submit(registry, second, 3, next)
  assert.deepEqual(relayState(), relayBefore)

  assert.equal(rotation.revoke(), true)
  assert.deepEqual(relayState(), relayBefore)
  assert.deepEqual(f.ledger(), { revocations: [record], confirmations: [] })
  const pending = rotation.status()
  assert.equal(pending.enrollment.blocked, true)
  assert.equal(pending.pendingApprovals.blocked, true)
  assert.deepEqual(pending.pendingTermination, [first.id, second.id])

  for (const [field, value] of Object.entries(payloads)) {
    assert.throws(() => rotation.confirm({ ...receipt(first), [field]: value }), unavailable)
  }
  assert.deepEqual(f.ledger().confirmations, [])
  assert.equal(rotation.confirm(receipt(first)), 'matched')
  assert.deepEqual(rotation.status().pendingTermination, [second.id])
  assert.equal(rotation.confirm(receipt(second)), 'matched')
  assert.equal(rotation.status().terminationComplete, true)

  const retiredReport = reportBody(first, 3, rollout.revision, record.revokedKeyId)
  assert.throws(() => registry.report(first.fingerprint, retiredReport, expiresAt),
    { status: 409, code: 'invalid-trust-revision' })
  assert.throws(() => registry.report(second.fingerprint, body, expiresAt), forbidden)
  submit(registry, first, 3, next)
  assert.deepEqual(read(registry).items, [row(first, 'target', iso()), row(second, 'target', iso())])
  assert.deepEqual(relayState(), relayBefore)

  const replacement = { ...first, generation: 2, fingerprint: '3'.padStart(64, '0') }
  const reopened = f.openChecked(next, [replacement, second])
  assert.deepEqual(read(reopened).items, [row(replacement, 'unreported'), row(second, 'target', iso())])
  assert.deepEqual(relayState(), [relayBefore[1]])
  assert.throws(() => reopened.report(first.fingerprint,
    reportBody(replacement, 1, next.revision, next.targetKeyId), expiresAt), forbidden)
  assert.deepEqual(rotation.status().pendingTermination, [first.id])
  assert.throws(() => rotation.confirm(receipt(first)), unavailable)
  submit(reopened, replacement, 1, next)
  assert.deepEqual(rotation.status().pendingTermination, [first.id])
  assert.equal(rotation.confirm(receipt(replacement)), 'matched')
  assert.equal(rotation.status().terminationComplete, true)
  assert.deepEqual(relayState(), [
    { ...relayBefore[0], generation: replacement.generation, fingerprint: replacement.fingerprint },
    relayBefore[1],
  ])
  assert.deepEqual(f.ledger(), {
    revocations: [record], confirmations: [receipt(first), receipt(replacement), receipt(second)],
  })
  f.assertStorage()
})
