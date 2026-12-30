import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { syntheticUpdateAuthority, updateConfirmation } from './registry/update-binding.mjs'
import { openSyntheticUpdateCampaign } from './registry/update-decision.mjs'
import { updateTarget } from './registry/update-preview.mjs'
import { signedUpdatePackage } from './tests/update-package-fixture.mjs'

for (const mode of ['idle', 'became-busy', 'changed-generation', 'unavailable', 'precomputed']) {
  test(`signed campaign cutoff reads current synthetic target status with ${mode}`, () => {
    using db = new DatabaseSync(':memory:')
    const campaign = openSyntheticUpdateCampaign(db)
    const confirmation = updateConfirmation(campaign.preview(1), 10)
    const liveAt = checkedAt => ({
      ...syntheticUpdateAuthority(), checkedAt,
      targets: campaign.roster().filter(row => row.stage !== null).map(updateTarget),
    })
    const status = new Map(confirmation.targets.map(target => [
      target.id, { id: target.id, generation: target.generation, busy: false, artifact: signedUpdatePackage(target) },
    ]))
    const id = campaign.approve(1, null, confirmation, liveAt(10), 10)
    assert.equal(campaign.recheck(id, confirmation, liveAt(11), 11), true)
    const reads = []
    const readPreflight = ({ attemptId, checkedAt, targets }) => {
      if (mode === 'unavailable') throw new Error('synthetic status unavailable')
      return {
        attemptId, checkedAt,
        targets: targets.map(targetId => {
          reads.push(targetId)
          return status.get(targetId)
        }),
      }
    }
    const first = status.get(confirmation.targets[0].id)
    if (mode === 'became-busy') first.busy = true
    if (mode === 'changed-generation') first.generation++
    const reports = confirmation.targets.map(binding => ({
      id: binding.id, binding, attemptId: id, status: 'success', startedAt: 11, observedAt: 12,
    }))
    const preflight = mode === 'precomputed' ?
      { attemptId: id, checkedAt: 12, targets: [...status.values()] } : readPreflight
    const result = campaign.cutoff(id, confirmation, liveAt(12), reports, 12, preflight)
    assert.equal(result.decision, mode === 'idle' ? 'expand' : 'stop')
    assert.equal(result.retryable, false)
    assert.deepEqual(reads, ['unavailable', 'precomputed'].includes(mode) ?
      [] : confirmation.targets.map(target => target.id))
  })
}
