import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import { createInstallationLifecycle } from './registry/installation-lifecycle.mjs'
import { createRolloutReview } from './registry/rollout-review.mjs'
import { openRolloutReviewSample } from './tests/rollout-review-sample.mjs'

const execution = ({ operationId, snapshot }, attemptId = operationId) =>
  ({ parentOperationId: operationId, operationId: attemptId, snapshotHash: snapshot.snapshotHash })

function pause({ db }, device) {
  const journal = createInstallationLifecycle(db, 'org')
  const access = { organizationId: 'org', allowedSites: new Set([device.site]) }
  const target = { deviceId: device.id, assetId: device.id, generation: device.generation, siteId: device.site }
  const { revision, enrollment } = journal.read(access, target)
  return journal.record(access, target, {
    operationId: randomUUID(), action: 'pause', expectedRevision: revision, enrollmentSequence: enrollment.sequence,
    proof: { kind: 'operator-attestation', reference: randomUUID() },
  })
}

function ownerAccess(member, allowed = ['s1']) {
  return { configured: member, admin: member.role === 'admin', allowed: new Set(allowed), revision: 'fixture' }
}

test('initial execution rechecks each retained target and hides decisions from unauthorized reads', t => {
  const f = openRolloutReviewSample()
  t.after(f.close)
  const [a, b, c, d] = f.devices
  assert.equal(pause(f, b).state, 'paused')
  let calls = 0
  const runtime = createRolloutReview({ db: f.db, organizationId: 'org', getAccess() {
    calls++
    if (calls === 3) return ownerAccess({ ...f.admin, role: 'viewer' })
    return ownerAccess(f.admin, calls === 4 ? [] : ['s1'])
  } })
  const input = execution(f)
  assert.throws(() => runtime.executeSynthetic({ ...input, snapshotHash: 'incorrect' }),
    { code: 'stale-rollout-admission' })
  assert.throws(() => runtime.executeSynthetic({ ...input, operationId: randomUUID() }),
    { code: 'stale-rollout-admission' })
  assert.equal(runtime.executeSynthetic(input), undefined)
  assert.equal(calls, 4)
  runtime.executeSynthetic(input)
  assert.equal(calls, 4)
  const read = () => f.review.read(f.operationId)
  const { admissions } = read()
  assert.deepEqual(admissions.map(({ id, decision }) => [id, decision]), [
    [a.id, 'simulated'], [b.id, 'device-paused'], [c.id, 'role-revoked'], [d.id, 'scope-changed'],
  ])
  for (const row of admissions) {
    assert.deepEqual(Object.keys(row).sort(), ['decidedAt', 'decision', 'generation', 'id', 'operationId'])
  }
  f.setAccess(f.other)
  assert.deepEqual(read().admissions, [])
  f.setAccess(f.viewer)
  assert.throws(read, { status: 403 })
  f.setAccess(f.admin, [])
  assert.throws(read, { status: 404 })
  f.setAccess(f.admin)
  assert.deepEqual(read().admissions, admissions)
})

test('replacement after target retention cannot execute the new registration', t => {
  const f = openRolloutReviewSample()
  t.after(f.close)
  const [a] = f.devices
  f.replace({ ...a, generation: 2, fingerprint: 'e'.repeat(64) })
  f.review.executeSynthetic(execution(f))
  const saved = f.db.prepare('SELECT generation, decision FROM rollout_admission WHERE id = ?').get(a.id)
  assert.deepEqual({ ...saved }, { generation: 1, decision: 'registration-changed' })
  assert.ok(f.review.read(f.operationId).admissions.every(row => row.id !== a.id))
})
