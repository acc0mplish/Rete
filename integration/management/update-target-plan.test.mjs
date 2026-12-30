import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { syntheticUpdateAuthority, updateConfirmation } from './registry/update-binding.mjs'
import { openSyntheticUpdateCampaign } from './registry/update-decision.mjs'
import { updateTarget } from './registry/update-preview.mjs'
import { openSyntheticUpdateRecovery } from './registry/update-recovery.mjs'
import { updatePreflightFixture } from './tests/update-package-fixture.mjs'
import { recoveryPreflight, recoveryReport } from './tests/update-recovery-fixture.mjs'

function fixture(db) {
  const campaign = openSyntheticUpdateCampaign(db)
  const confirmation = updateConfirmation(campaign.preview(1), 10)
  const live = checkedAt => ({
    ...syntheticUpdateAuthority(), checkedAt,
    targets: campaign.roster().filter(row => row.stage !== null).map(updateTarget),
  })
  const id = campaign.approve(1, null, confirmation, live(10), 10)
  assert.equal(campaign.recheck(id, confirmation, live(11), 11), true)
  const reads = []
  const targets = confirmation.targets
  const reports = targets.map(binding => ({
    id: binding.id, attemptId: id, binding, status: 'success', startedAt: 12, observedAt: 12,
  }))
  const cut = mutate => campaign.cutoff(id, confirmation, live(12), reports, 12, {
    readTarget(request) {
      assert.deepEqual(request, { attemptId: id, checkedAt: 12, targets: [targets[reads.length].id] })
      const target = targets[reads.length]
      reads.push(target.id)
      const evidence = updatePreflightFixture({ id, targets: [target] }, 12)
      evidence.live = live(12)
      mutate(evidence, reads.length - 1)
      return evidence
    },
  })
  return { campaign, id, targets, live, reports, cut, reads }
}

test('mixed cutoff holds only the busy target and retains idle failure for recovery', () => {
  using db = new DatabaseSync(':memory:')
  const { campaign, id, targets, live, reports, cut, reads } = fixture(db)
  const [busy, failed, healthy] = targets
  reports.shift()
  reports[0].status = 'failure'
  const result = cut((evidence, index) => { evidence.targets[0].busy = index === 0 })
  assert.deepEqual(reads, targets.map(row => row.id))
  assert.deepEqual(result.targetDecisions, targets.map(({ id }, index) =>
    ({ id, decision: index === 0 ? 'defer' : 'idle' })))
  assert.deepEqual(result.counts, { success: 3, failure: 1, unknown: 0, held: 1, canceled: 0 })
  assert.deepEqual(result.outcomes[0], { id: busy.id, status: 'held', startedAt: null, observedAt: null })
  assert.equal(result.outcomes.length, targets.length)
  assert.equal(result.evidenceValid, true)
  assert.equal(result.decision, 'stop')
  assert.equal(result.retryable, true)
  assert.throws(() => campaign.preview(2), /update-stage-locked/)
  assert.deepEqual(campaign.preview(1, id).targets, [failed])
  assert.throws(() => cut(() => assert.fail('cutoff replay read a target')), /update-cutoff-unavailable/)

  const recovery = openSyntheticUpdateRecovery(db)
  const begin = target => recovery.begin(id, target.id, live(14), 14,
    () => recoveryPreflight(id, target, 'rollback', 14), true)
  assert.equal(begin(busy), null)
  assert.equal(begin(healthy), null)
  const handoff = begin(failed)
  assert.equal(handoff.targetId, failed.id)
  assert.equal(recovery.report(id, failed.id, recoveryReport(handoff, 15), 15), true)
  assert.deepEqual(campaign.readAttempt(id).cutoff, result)
})

test('all idle signed observations still allow stage expansion', () => {
  using db = new DatabaseSync(':memory:')
  const { campaign, targets, cut, reads } = fixture(db)
  const result = cut(() => {})
  assert.deepEqual(reads, targets.map(row => row.id))
  assert.equal(result.decision, 'expand')
  assert.equal(campaign.preview(2).stage, 2)
})

test('a busy target with a claimed install keeps its report and blocks retry', () => {
  using db = new DatabaseSync(':memory:')
  const { campaign, id, targets, reports, cut } = fixture(db)
  reports[0].status = 'failure'
  const result = cut((evidence, index) => { evidence.targets[0].busy = index === 0 })
  assert.equal(result.targetDecisions[0].decision, 'defer')
  assert.deepEqual(result.outcomes[0], { id: targets[0].id, status: 'failure', startedAt: 12, observedAt: 12 })
  assert.equal(result.evidenceValid, false)
  assert.equal(result.decision, 'stop')
  assert.equal(result.retryable, false)
  assert.throws(() => campaign.preview(1, id), /update-parent-unavailable/)
})

const mismatches = {
  attempt: evidence => { evidence.attemptId += '/retry' },
  time: evidence => { evidence.checkedAt-- },
  target: evidence => { evidence.targets[0].id = 'other' },
  missing: evidence => { evidence.targets.length = 0 },
  duplicate: evidence => { evidence.targets.push(evidence.targets[0]) },
  generation: evidence => { evidence.targets[0].generation++ },
  busy: evidence => { delete evidence.targets[0].busy },
  signature: evidence => { evidence.targets[0].artifact.signature.fill(0) },
  actor: evidence => { evidence.live.session.actor = 'other' },
  session: evidence => { evidence.live.session.active = false },
  policy: evidence => { evidence.live.approval.revision++ },
  expired: evidence => { evidence.live.expiresAt = 12 },
  'durable pin': (_, db) => { db.exec('DELETE FROM synthetic_update_artifact_pin') },
  'durable recheck': (_, db) => { db.exec('UPDATE synthetic_update_recheck SET checked_at = 10') },
  'saved confirmation': (_, db) => {
    db.exec("UPDATE synthetic_update_attempt SET confirmation = json_set(confirmation, '$.approvedAt', 9)")
  },
}

for (const [name, mutate] of Object.entries(mismatches)) {
  test(`later target fails closed on ${name} mismatch`, () => {
    using db = new DatabaseSync(':memory:')
    const { campaign, id, targets, reports, cut } = fixture(db)
    reports.shift()
    reports[0].status = 'failure'
    const result = cut((evidence, index) => {
      if (index === 0) evidence.targets[0].busy = true
      if (index === 1) mutate(evidence, db)
    })
    assert.deepEqual(result.targetDecisions.slice(0, 2).map(row => row.decision), ['defer', 'reject'])
    assert.equal(result.outcomes.length, targets.length)
    assert.equal(result.counts.held, 1)
    assert.equal(result.counts.failure, 1)
    assert.equal(result.decision, 'stop')
    assert.equal(result.retryable, false)
    assert.ok(db.prepare('SELECT 1 FROM synthetic_update_rejection WHERE id = ?').get(id))
    assert.throws(() => campaign.preview(2), /update-stage-locked/)
    assert.throws(() => campaign.preview(1, id), /update-parent-unavailable/)
  })
}
