import assert from 'node:assert/strict'
import { createPrivateKey, sign } from 'node:crypto'
import { updateArtifactPolicy } from '../registry/update-artifact.mjs'
import { syntheticUpdateAuthority, updateConfirmation } from '../registry/update-binding.mjs'
import { openSyntheticUpdateCampaign } from '../registry/update-decision.mjs'
import { updateTarget } from '../registry/update-preview.mjs'
import {
  recoveryMarker, recoveryPackageName, updateRecoveryMessage,
} from '../registry/update-recovery.mjs'
import { trustedUpdatePreflight } from './update-execution-evidence.mjs'
import { signedUpdatePackage } from './update-package-fixture.mjs'

// The existing public synthetic signing seed is available only in fixtures.
const key = createPrivateKey({
  key: Buffer.from('302e020100300506032b657004220420' +
    '9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60', 'hex'),
  format: 'der', type: 'pkcs8',
})

export function failedUpdateFixture(db, expiresAt, recheckExpiry) {
  const campaign = openSyntheticUpdateCampaign(db)
  const targets = campaign.roster().filter(row => row.stage !== null).map(updateTarget)
  const live = checkedAt => ({ ...syntheticUpdateAuthority(), checkedAt, targets })
  const confirmation = updateConfirmation(campaign.preview(1), 10)
  const id = campaign.approve(1, null, confirmation, { ...live(10), expiresAt }, 10)
  assert.equal(campaign.recheck(id, confirmation, { ...live(11), expiresAt: recheckExpiry }, 11), true)
  const reports = confirmation.targets.map((binding, index) => ({
    id: binding.id, attemptId: id, binding, status: index < 2 ? 'failure' : 'success',
    startedAt: 12, observedAt: 12,
  }))
  const cutoff = campaign.cutoff(id, confirmation, live(12), reports, 12,
    trustedUpdatePreflight(confirmation, 12))
  assert.equal(cutoff.retryable, true)
  return { id, targets, live }
}

export function recoveryPreflight(id, target, direction, now, overrides = {}) {
  const version = direction === 'rollback' ? '1' : '3'
  const scope = {
    attemptId: id, cutoffAt: 12, targetId: target.id, generation: target.generation,
    policy: updateArtifactPolicy(target), direction, packageName: recoveryPackageName,
    version, installedVersion: '2', allowDowngrade: direction === 'rollback',
    approvedAt: 13, expiresAt: 30, ...overrides,
  }
  const bytes = Buffer.from(recoveryMarker(version))
  return {
    attemptId: id, checkedAt: now, targets: [{
      id: target.id, generation: target.generation, busy: false, installedVersion: '2',
      artifact: signedUpdatePackage(target),
      recovery: { ...scope, bytes, signature: sign(null, updateRecoveryMessage(scope, bytes), key) },
    }],
  }
}

export function recoveryReport(handoff, observedAt) {
  const { attemptId, targetId, generation, startedAt, version, packageName } = handoff
  return {
    attemptId, targetId, generation, startedAt, observedAt, status: 'healthy',
    packageName, version, marker: recoveryMarker(version),
  }
}
