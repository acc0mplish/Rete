import { types } from 'node:util'
import { parseTrustCheckpoint } from './trust-rollout-config.mjs'
import { fail } from './validation.mjs'

const unavailable = () => fail(503, 'unavailable')

// The caller supplies a synchronous reader of independently verified evidence.
export function readTrustCheckpoint(dependencies, organizationId) {
  if (!Object.hasOwn(dependencies, 'trustCheckpointProvider')) return undefined
  let checkpoint
  try {
    const provider = dependencies.trustCheckpointProvider
    if (typeof provider === 'function') {
      const evidence = provider(organizationId)
      if (types.isPromise(evidence)) Promise.prototype.then.call(evidence, undefined, () => {})
      else checkpoint = parseTrustCheckpoint(evidence)
    }
  } catch {
    unavailable()
  }
  if (!checkpoint || checkpoint.organizationId !== organizationId) unavailable()
  return checkpoint
}

export function checkTrustCheckpoint(checkpoint, revision, previousKeyId, targetKeyId) {
  if (!Number.isSafeInteger(revision) || revision < checkpoint.revision ||
      checkpoint.retired.has(previousKeyId) || checkpoint.retired.has(targetKeyId) ||
      (revision === checkpoint.revision &&
        (previousKeyId !== checkpoint.previousKeyId || targetKeyId !== checkpoint.targetKeyId))) unavailable()
}

export function requireExactTrustCheckpoint(checkpoint, revision, previousKeyId, targetKeyId) {
  if (!checkpoint || revision !== checkpoint.revision) unavailable()
  checkTrustCheckpoint(checkpoint, revision, previousKeyId, targetKeyId)
}
