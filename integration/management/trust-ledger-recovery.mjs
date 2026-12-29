import { DatabaseSync } from 'node:sqlite'
import { isDeepStrictEqual } from 'node:util'
import { readTrustCheckpoint, requireExactTrustCheckpoint } from './registry/trust-checkpoint.mjs'
import { guarded, readCheckpointState, unavailable } from './registry/trust-rollout-store.mjs'
import { applyHostTermination, evaluateTrustRevocation, reconcileTrustRevocation } from './trust-revocation.mjs'
import { independentLedgers, parseTrustRevocation } from './trust-revocation-store.mjs'

function readHistory(store, organizationId) {
  if (store?.organizationId !== organizationId) unavailable()
  const rows = store.revocations()
  if (!Array.isArray(rows)) unavailable()
  let previousRevision = 0
  const keys = new Set()
  const records = Array.from(rows, row => {
    const record = parseTrustRevocation(row)
    if (!record || record.organizationId !== organizationId ||
        record.revision <= previousRevision || keys.has(record.revokedKeyId)) unavailable()
    previousRevision = record.revision
    keys.add(record.revokedKeyId)
    return record
  })
  const latest = store.latest()
  const head = latest === undefined ? undefined : parseTrustRevocation(latest)
  if ((latest !== undefined && !head) || !isDeepStrictEqual(head, records.at(-1))) unavailable()
  return records
}

// Trusted evidence and the current host roster come from outside the restore set.
function readRecovery({ registryPath, organizationId, evidence, trustedRevocations, store, hosts }) {
  if (!evidence || !independentLedgers(store, trustedRevocations) ||
      !Array.isArray(hosts)) unavailable()
  const checkpoint = readTrustCheckpoint(evidence, organizationId)
  if (!checkpoint) unavailable()
  const revocations = readHistory(trustedRevocations, organizationId)
  if (revocations.length !== checkpoint.retired.size ||
      revocations.some(record => record.revision > checkpoint.revision ||
        !checkpoint.retired.has(record.revokedKeyId))) unavailable()
  const restored = readHistory(store, organizationId)
  if (!isDeepStrictEqual(restored, revocations)) unavailable()
  const confirmations = store.confirmations()
  if (!Array.isArray(confirmations)) unavailable()

  const db = new DatabaseSync(registryPath, { readOnly: true })
  try {
    db.exec('BEGIN')
    const state = readCheckpointState(db, organizationId)
    requireExactTrustCheckpoint(checkpoint, state.revision, state.previous_key_id, state.target_key_id)
    const reconciled = reconcileTrustRevocation(db, organizationId, checkpoint, {
      organizationId, revocations: () => restored, latest: () => restored.at(-1),
    })
    if (!isDeepStrictEqual(readTrustCheckpoint(evidence, organizationId), checkpoint) ||
        !isDeepStrictEqual(readHistory(trustedRevocations, organizationId), revocations) ||
        !isDeepStrictEqual(readHistory(store, organizationId), restored) ||
        !independentLedgers(store, trustedRevocations)) unavailable()
    return { revision: reconciled.revision, context: { organizationId, checkpoint, revocations, hosts, confirmations } }
  } finally {
    db.close()
  }
}

export function recoverTrustLedger(options) {
  return guarded(() => {
    const { revision, context } = readRecovery(options)
    return Object.freeze({ revision, ...evaluateTrustRevocation(context) })
  })
}

export function recordRecoveredHostTermination(options, confirmation) {
  return guarded(() => {
    const current = { ...options }
    const { context } = readRecovery(current)
    const status = applyHostTermination(current.store, confirmation, context)
    return Object.freeze({ status, recovery: recoverTrustLedger(current) })
  })
}
