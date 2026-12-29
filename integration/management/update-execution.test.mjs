import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { updateArtifactPolicy } from './registry/update-artifact.mjs'
import { syntheticUpdateAuthority, updateConfirmation } from './registry/update-binding.mjs'
import { openSyntheticUpdateCampaign } from './registry/update-decision.mjs'
import { updateTarget } from './registry/update-preview.mjs'

const mutations = {
  missing: fixture => { delete fixture.preflight },
  attempt: ({ preflight }) => { preflight.attemptId = 'stage-1/retry' },
  timestamp: ({ preflight }) => { preflight.checkedAt-- },
  futureTimestamp: ({ preflight }) => { preflight.checkedAt++ },
  missingTarget: ({ preflight }) => { preflight.targets.pop() },
  duplicateTarget: ({ preflight }) => { preflight.targets.push(preflight.targets[0]) },
  wrongTarget: ({ preflight }) => { preflight.targets[0].id = 'unknown' },
  wrongGeneration: ({ preflight }) => { preflight.targets[0].generation++ },
  busy: ({ preflight }) => { preflight.targets[0].busy = true },
  unavailableBusyState: ({ preflight }) => { delete preflight.targets[0].busy },
  unavailableVerification: ({ preflight }) => { delete preflight.targets[0].verification },
  revokedApproval: ({ live }) => { live.approval.active = false },
  inactiveSession: ({ live }) => { live.session.active = false },
  replacedSession: ({ live }) => { live.session.id = 'other' },
  staleLive: ({ live }) => { live.checkedAt-- },
  expired: ({ live }) => { live.expiresAt = 12 },
  changedRoster: ({ live }) => { live.targets.at(-1).version = 'other' },
  changedConfirmation: ({ confirmation }) => { confirmation.targets[0].profile = 'other' },
}

for (const key of [
  'verified', 'signature', 'checksum', 'product', 'brand', 'channel', 'platform',
  'architecture', 'profile', 'version', 'build',
]) {
  mutations[key] = ({ preflight }) => {
    preflight.targets[0].verification[key] = key === 'verified' ? false : 'wrong'
  }
}

for (const [name, mutate] of [['exact', () => {}], ...Object.entries(mutations)]) {
  test(`actual update cutoff checks ${name}`, () => {
    using db = new DatabaseSync(':memory:')
    const campaign = openSyntheticUpdateCampaign(db)
    const plan = campaign.preview(1)
    const confirmation = updateConfirmation(plan, 10)
    const liveAt = checkedAt => ({
      ...syntheticUpdateAuthority(), checkedAt,
      targets: campaign.roster().filter(row => row.stage !== null).map(updateTarget),
    })
    const id = campaign.approve(1, null, confirmation, liveAt(10), 10)
    assert.equal(campaign.recheck(id, confirmation, liveAt(11), 11), true)
    const fixture = {
      confirmation: structuredClone(confirmation), live: liveAt(12),
      preflight: { attemptId: id, checkedAt: 12, targets: plan.targets.map(target => ({
        id: target.id, generation: target.generation, busy: false,
        verification: { verified: true, ...updateArtifactPolicy(target) },
      })) },
    }
    const reports = plan.targets.map(binding => ({
      id: binding.id, attemptId: id, binding, status: 'success', startedAt: 11, observedAt: 12,
    }))
    mutate(fixture)
    const result = campaign.cutoff(id, fixture.confirmation, fixture.live, reports, 12, fixture.preflight)
    assert.equal(result.decision, name === 'exact' ? 'expand' : 'stop')
    assert.equal(result.retryable, false)
    if (name === 'exact') {
      assert.equal(campaign.preview(2).stage, 2)
    } else {
      assert.ok(db.prepare('SELECT 1 FROM synthetic_update_rejection WHERE id = ?').get(id))
      assert.throws(() => campaign.preview(2), /update-stage-locked/)
    }
  })
}

test('retry requires new evidence bound to the retry and only its approved targets', () => {
  for (const mode of ['exact', 'parent-attempt', 'parent-roster']) {
    using db = new DatabaseSync(':memory:')
    const campaign = openSyntheticUpdateCampaign(db)
    const live = checkedAt => ({
      ...syntheticUpdateAuthority(), checkedAt,
      targets: campaign.roster().filter(row => row.stage !== null).map(updateTarget),
    })
    const prepare = (parentId, now) => {
      const plan = campaign.preview(1, parentId)
      const confirmation = updateConfirmation(plan, now)
      const id = campaign.approve(1, parentId, confirmation, live(now), now)
      assert.equal(campaign.recheck(id, confirmation, live(now + 1), now + 1), true)
      const preflight = { attemptId: id, checkedAt: now + 2, targets: plan.targets.map(target => ({
        id: target.id, generation: target.generation, busy: false,
        verification: { verified: true, ...updateArtifactPolicy(target) },
      })) }
      const reports = plan.targets.map((binding, index) => ({
        id: binding.id, attemptId: id, binding, status: !parentId && index === 0 ? 'failure' : 'success',
        startedAt: now + 1, observedAt: now + 2,
      }))
      return { id, preflight, cut: () =>
        campaign.cutoff(id, confirmation, live(now + 2), reports, now + 2, preflight) }
    }
    const parent = prepare(null, 10)
    assert.equal(parent.cut().retryable, true)
    const retry = prepare(parent.id, 20)
    if (mode === 'parent-attempt') retry.preflight.attemptId = parent.id
    if (mode === 'parent-roster') retry.preflight.targets = parent.preflight.targets
    assert.equal(retry.cut().decision, mode === 'exact' ? 'retry-reviewed' : 'stop')
    assert.throws(() => campaign.preview(2), /update-stage-locked/)
  }
})
