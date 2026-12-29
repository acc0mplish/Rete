import { statSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { isDeepStrictEqual } from 'node:util'
import { readTrustCheckpoint, requireExactTrustCheckpoint } from './registry/trust-checkpoint.mjs'
import { guarded, readCheckpointState, unavailable } from './registry/trust-rollout-store.mjs'
import { openTrustEvidence } from './trust-evidence.mjs'
import { applyHostTermination, evaluateTrustRevocation, reconcileTrustRevocation } from './trust-revocation.mjs'
import { openTrustRevocationStore, parseHostConfirmation } from './trust-revocation-store.mjs'
import {
  readRotationCohort, readRotationPrior, requireRotationAcknowledgements, requireTrustedTermination,
} from './trust-rotation-evidence.mjs'

function fileIdentity(path) {
  if (typeof path !== 'string' || !path.trim() || path.startsWith('file:') || path === ':memory:') unavailable()
  const file = statSync(path, { bigint: true })
  if (!file.isFile() || !file.ino) unavailable()
  return `${file.dev}/${file.ino}`
}

function covers(records, checkpoint) {
  return records.length === checkpoint.retired.size && records.every(record =>
    record.revision <= checkpoint.revision && checkpoint.retired.has(record.revokedKeyId))
}

export function createTrustRotation({
  organizationId, registryPath, evidencePath, revocationPath, readAuthoritativeSnapshot,
  terminationIssuer, readTrustedTermination,
}) {
  const paths = [registryPath, evidencePath, revocationPath]
  return guarded(() => {
    const identities = paths.map(fileIdentity)
    if (new Set(identities).size !== paths.length) unavailable()

    function checkFiles() {
      if (!isDeepStrictEqual(paths.map(fileIdentity), identities)) unavailable()
    }

    function run(operation) {
      return guarded(() => {
        checkFiles()
        const handles = []
        const own = handle => { handles.push(handle); return handle }
        try {
          const evidence = own(openTrustEvidence(evidencePath, organizationId))
          const store = own(openTrustRevocationStore(revocationPath, organizationId))
          const db = own(new DatabaseSync(registryPath))
          const evidenceLock = own(new DatabaseSync(evidencePath))
          db.exec('BEGIN IMMEDIATE')
          evidenceLock.exec('BEGIN IMMEDIATE')
          const checkpoint = readTrustCheckpoint(evidence, organizationId)
          const state = readCheckpointState(db, organizationId)
          requireExactTrustCheckpoint(checkpoint, state.revision, state.previous_key_id, state.target_key_id)
          const revocations = store.revocations()
          reconcileTrustRevocation(db, organizationId, checkpoint, {
            organizationId, revocations: () => revocations, latest: () => revocations.at(-1),
          })
          if (!covers(revocations, checkpoint)) {
            const prior = readRotationPrior(evidenceLock, checkpoint)
            if (!covers(revocations, prior)) unavailable()
          }
          const cohort = readRotationCohort(db, organizationId, readAuthoritativeSnapshot)
          function recheck() {
            if (!isDeepStrictEqual(readRotationCohort(db, organizationId, readAuthoritativeSnapshot), cohort) ||
                !isDeepStrictEqual(store.revocations(), revocations)) unavailable()
            checkFiles()
          }
          return operation({ db, evidenceLock, state, checkpoint, store, revocations, cohort, recheck })
        } finally {
          for (const handle of handles.reverse()) handle.close()
        }
      })
    }

    function status(context) {
      const { checkpoint, store, revocations, cohort } = context
      const confirmations = store.confirmations()
      context.recheck()
      return evaluateTrustRevocation({
        organizationId, checkpoint, revocations, hosts: cohort.hosts, confirmations,
      })
    }

    return Object.freeze({
      status: () => run(status),
      revoke: () => run(context => {
        const { db, evidenceLock, state, checkpoint, store, revocations, cohort } = context
        if (state.active !== 1) unavailable()
        const prior = readRotationPrior(evidenceLock, checkpoint)
        const next = {
          organizationId, revision: checkpoint.revision, revokedKeyId: prior.previousKeyId,
        }
        if (isDeepStrictEqual(revocations.at(-1), next)) {
          if (!covers(revocations.slice(0, -1), prior)) unavailable()
          context.recheck()
          return false
        }
        if (!covers(revocations, prior)) unavailable()
        context.recheck()
        requireRotationAcknowledgements(db, cohort.rows, checkpoint.revision, Date.now())
        return store.record(next)
      }),
      confirm: confirmation => run(context => {
        const { checkpoint, store, revocations, cohort } = context
        const record = parseHostConfirmation(confirmation)
        const revocation = revocations.at(-1)
        const host = cohort.rows.find(row => row.id === record?.deviceId)
        if (!record || record.organizationId !== organizationId || !revocation ||
            record.revision !== revocation.revision || host?.generation !== record.generation) unavailable()
        requireTrustedTermination(readTrustedTermination, terminationIssuer, {
          ...record, revokedKeyId: revocation.revokedKeyId, site: host.site, binding: host.binding,
        })
        context.recheck()
        return applyHostTermination(store, record, {
          organizationId, checkpoint, revocations, hosts: cohort.hosts,
        })
      }),
    })
  })
}
