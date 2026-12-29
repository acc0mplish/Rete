import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { createInstallationLifecycle } from './registry/installation-lifecycle.mjs'
import { createRolloutReview } from './registry/rollout-review.mjs'
import { openRolloutReviewSample } from './tests/rollout-review-sample.mjs'

test('SQLite reopen preserves initial and selected retry decisions across role and pause transitions', t => {
  const epoch = Date.parse('2026-05-01T12:00:00.000Z')
  t.mock.timers.enable({ apis: ['Date'], now: epoch })
  const f = openRolloutReviewSample()
  t.after(f.close)
  const [a, b] = f.devices
  const path = f.db.prepare('PRAGMA database_list').get().file
  let member = f.admin
  const open = run => {
    const db = new DatabaseSync(path)
    try {
      const review = createRolloutReview({ db, organizationId: 'org', getAccess: () => ({
        configured: member, admin: member.role === 'admin', allowed: new Set(['s1']), revision: 'fixture',
      }) })
      return run(review, db)
    } finally { db.close() }
  }

  const initial = { operationId: f.operationId, parentOperationId: f.operationId,
    snapshotHash: f.snapshot.snapshotHash }
  const retryId = randomUUID()
  const retry = { ...initial, operationId: retryId }
  const initialHistory = open(review => {
    review.executeSynthetic(initial)
    return review.read(f.operationId).admissions
  })
  assert.equal(initialHistory.length, f.devices.length)
  assert.ok(initialHistory.every(row => row.decision === 'simulated'))

  t.mock.timers.setTime(epoch + 1000)
  f.claim(a)
  f.claim(b)
  t.mock.timers.setTime(epoch + 900_000)
  open(review => {
    const { principalId, scopeRevision, snapshotHash } = review.read(f.operationId)
    review.confirm(f.operationId, { operationId: retryId, principalId, scopeRevision, snapshotHash,
      reason: 'attempt-expired', targets: [{ id: a.id, generation: 1, attempt: 1 }] })
  })

  const journal = createInstallationLifecycle(f.db, 'org')
  const grant = { organizationId: 'org', allowedSites: new Set(['s1']) }
  const target = { deviceId: a.id, assetId: a.id, generation: 1, siteId: 's1' }
  const { enrollment, revision } = journal.read(grant, target)
  assert.equal(journal.record(grant, target, {
    enrollmentSequence: enrollment.sequence, expectedRevision: revision,
    action: 'pause', operationId: randomUUID(),
    proof: { kind: 'operator-attestation', reference: randomUUID() },
  }).state, 'paused')

  t.mock.timers.setTime(epoch + 900_001)
  const deniedRetryId = randomUUID()
  open(review => {
    const { principalId, scopeRevision, snapshotHash } = review.read(f.operationId)
    review.confirm(f.operationId, { operationId: deniedRetryId, principalId, scopeRevision, snapshotHash,
      reason: 'attempt-expired', targets: [{ id: b.id, generation: 1, attempt: 1 }] })
    f.db.exec('BEGIN IMMEDIATE')
    try {
      assert.throws(() => review.executeSynthetic(retry), /database is locked/)
    } finally {
      f.db.exec('ROLLBACK')
    }
    assert.ok(review.read(f.operationId).admissions.every(row => row.operationId !== retryId))
    review.executeSynthetic(retry)
    member = { ...f.admin, role: 'viewer' }
    review.executeSynthetic({ ...retry, operationId: deniedRetryId })
    assert.throws(() => review.read(f.operationId), { status: 403 })
  })

  member = f.admin
  t.mock.timers.setTime(epoch + 900_002)
  open(review => {
    const before = review.read(f.operationId).admissions
    assert.deepEqual(before.filter(row => row.operationId === f.operationId), initialHistory)
    assert.deepEqual(before.filter(row => row.operationId === retryId).map(({ id, decision }) => [id, decision]),
      [[a.id, 'device-paused']])
    assert.deepEqual(before.filter(row => row.operationId === deniedRetryId).map(({ id, decision }) => [id, decision]),
      [[b.id, 'role-revoked']])
    review.executeSynthetic(initial)
    review.executeSynthetic(retry)
    review.executeSynthetic({ ...retry, operationId: deniedRetryId })
    assert.deepEqual(review.read(f.operationId).admissions, before)
    assert.deepEqual(review.read(f.operationId, new Date(epoch).toISOString()).admissions, initialHistory)
  })
})
