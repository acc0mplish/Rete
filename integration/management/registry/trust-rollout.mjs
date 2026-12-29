import { isOperationId } from './receipts.mjs'
import { checkTrustCheckpoint } from './trust-checkpoint.mjs'
import { createTrustRolloutAudit } from './trust-rollout-audit.mjs'
import { validTrustObservation } from './trust-rollout-config.mjs'
import { createTrustRolloutReader } from './trust-rollout-read.mjs'
import {
  createRolloutStore, guarded, readCheckpointState, reconcileRolloutStore, timestamp, unavailable,
} from './trust-rollout-store.mjs'
import { fail } from './validation.mjs'

const reconciled = new WeakMap()

export function verifyTrustRolloutCheckpoint(db, organizationId, rollout, checkpoint) {
  if (!checkpoint) return
  guarded(() => {
    if (!rollout || rollout.organizationId !== organizationId) unavailable()
    const state = readCheckpointState(db, organizationId)
    checkTrustCheckpoint(checkpoint, state.revision, state.previous_key_id, state.target_key_id)
    checkTrustCheckpoint(checkpoint, rollout.revision, rollout.previousKeyId, rollout.targetKeyId)
  })
}

export function reconcileTrustRollout(db, organizationId, rollout, startup, checkRoster) {
  return guarded(() => {
    const expected = reconcileRolloutStore(db, organizationId, rollout, startup)
    if (Boolean(expected.active) !== (rollout !== undefined) ||
        (rollout && (rollout.organizationId !== organizationId || rollout.revision !== expected.revision ||
          rollout.previousKeyId !== expected.previous_key_id || rollout.targetKeyId !== expected.target_key_id))) unavailable()
    const store = createRolloutStore(db, organizationId, expected)
    const audit = createTrustRolloutAudit(db, organizationId)
    const findOutage = db.prepare('SELECT active FROM site_review_outage WHERE site = ?')
    const token = Object.freeze({})
    reconciled.set(token, { db, organizationId, rollout, expected, store, audit, findOutage, checkRoster })
    return token
  })
}

export function createTrustRollout({
  db, organizationId, rollout, token, scope, transact, readScopedDevices, checkActiveBinding, outages,
}) {
  const context = reconciled.get(token)
  if (!context || context.db !== db || context.organizationId !== organizationId || context.rollout !== rollout) unavailable()
  const { expected, store, audit, findOutage, checkRoster } = context

  const revision = expected.active === 1 ? expected.revision : null
  const read = createTrustRolloutReader({
    scope, transact, readScopedDevices, checkActiveBinding, checkRoster, outages, store, revision, audit, findOutage,
  })

  function write(saved, body, receivedAt) {
    return guarded(() => {
      store.checkCurrent()
      if (!isOperationId(saved.binding) || !Number.isSafeInteger(body.sequence) ||
          body.sequence <= saved.sequence) unavailable()
      timestamp(receivedAt)
      checkActiveBinding(saved)
      let status
      if (Object.hasOwn(body, 'trustObservation')) {
        const observation = body.trustObservation
        if (!validTrustObservation(observation)) fail(400, 'invalid-report')
        if (revision === null || observation.organizationId !== organizationId) fail(403, 'forbidden')
        if (observation.revision !== revision) fail(409, 'invalid-trust-revision')
        if (observation.keyId === expected.target_key_id) status = 'target'
        else if (observation.keyId === expected.previous_key_id) status = 'previous'
        else status = 'unexpected'
      }
      return store.write(saved, revision, body.sequence, receivedAt, status)
    })
  }

  return { write, read }
}
