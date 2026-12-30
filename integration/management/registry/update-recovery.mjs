import { createPublicKey, verify } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { updateArtifactPin } from './update-artifact.mjs'
import { recheckUpdateBinding } from './update-binding.mjs'
import { openSyntheticUpdateCampaign } from './update-decision.mjs'
import { verifiedUpdatePreflight } from './update-preflight.mjs'
import { updateTime } from './update-preview.mjs'
import { openUpdateRecoveryJournal } from './update-recovery-journal.mjs'

const choices = Object.freeze({ rollback: '1', rollforward: '3' })
export const recoveryPackageName = 'fixture-update-recovery-marker'

export function recoveryMarker(version) {
  return `${recoveryPackageName} ${version}\n`
}

export function updateRecoveryMessage(scope, bytes) {
  return Buffer.from(JSON.stringify(['rete-synthetic-update-recovery-v1', scope, bytes.toString('base64')]))
}

function approvedPackage(attempt, target, row, now) {
  const original = updateArtifactPin(target)
  const proof = row.recovery
  const direction = proof?.direction
  if (!original || typeof direction !== 'string' || !Object.hasOwn(choices, direction)) return null
  const version = choices[direction]
  if (row.installedVersion !== '2' &&
      !(direction === 'rollforward' && row.installedVersion === '1')) return null
  const { publicKeyHex, ...policy } = original
  const scope = {
    attemptId: attempt.confirmation.id, cutoffAt: attempt.cutoff.at, targetId: target.id,
    generation: target.generation, policy, direction, packageName: recoveryPackageName,
    version, installedVersion: row.installedVersion, allowDowngrade: direction === 'rollback',
    approvedAt: proof.approvedAt, expiresAt: proof.expiresAt,
  }
  if (!updateTime(scope.approvedAt) || scope.approvedAt < scope.cutoffAt || scope.approvedAt > now ||
      !updateTime(scope.expiresAt) || now >= scope.expiresAt ||
      !Buffer.isBuffer(proof.bytes) || !proof.bytes.equals(Buffer.from(recoveryMarker(version))) ||
      !Buffer.isBuffer(proof.signature) || proof.signature.length !== 64) return null

  const key = createPublicKey({
    key: Buffer.from('302a300506032b6570032100' + publicKeyHex, 'hex'), format: 'der', type: 'spki',
  })
  const bytes = Buffer.from(proof.bytes)
  return verify(null, updateRecoveryMessage(scope, bytes), key, proof.signature) ? scope : null
}

function eligible(attempt, targetId) {
  const { confirmation, cutoff } = attempt ?? {}
  if (cutoff?.retryable !== true || cutoff.evidenceValid !== true) return null
  const outcome = cutoff.outcomes.find(row => row.id === targetId)
  if (outcome?.status !== 'failure') return null
  return confirmation.targets.find(target => target.id === targetId)
}

export function openSyntheticUpdateRecovery(db) {
  const campaign = openSyntheticUpdateCampaign(db)
  function authorized(handoff, now) {
    const saved = campaign.approvedExpiry(handoff.attemptId)
    return updateTime(now) && (saved === null || (updateTime(saved) && now < saved)) &&
      updateTime(handoff.validUntil) && now < handoff.validUntil &&
      updateTime(handoff.expiresAt) && now < handoff.expiresAt
  }
  const journal = openUpdateRecoveryJournal(db, authorized)

  function begin(attemptId, targetId, live, now, readPreflight, channelAvailable = false) {
    const attempt = campaign.readAttempt(attemptId)
    const target = eligible(attempt, targetId)
    if (!target || !updateTime(now) || now <= attempt.cutoff.at ||
        !recheckUpdateBinding(attempt.confirmation, campaign.roster(), live, now) ||
        journal.get(attemptId, targetId)) return null

    const saved = campaign.approvedExpiry(attemptId)
    const limit = live.expiresAt
    if (saved !== null && (!updateTime(saved) || now >= saved)) return null
    if (limit !== undefined && (!updateTime(limit) || now >= limit)) return null

    let scope
    const rows = verifiedUpdatePreflight({ id: attemptId, targets: [target] }, readPreflight, now, row => {
      scope = approvedPackage(attempt, target, row, now)
      return Boolean(scope)
    })
    if (!rows || !recheckUpdateBinding(attempt.confirmation, campaign.roster(), live, now) ||
        live.expiresAt !== limit || campaign.approvedExpiry(attemptId) !== saved) return null
    const handoff = {
      ...scope, validUntil: Math.min(scope.expiresAt, saved ?? Infinity, limit ?? Infinity),
      startedAt: now, channel: channelAvailable === true ? 'package' : 'manual',
    }
    return journal.start(handoff) ? handoff : null
  }

  function report(attemptId, targetId, evidence, now) {
    const record = journal.get(attemptId, targetId)
    const attempt = campaign.readAttempt(attemptId)
    const target = eligible(attempt, targetId)
    if (!target || !record || record.report || record.handoff.generation !== target.generation) return false
    const { handoff } = record
    const expected = {
      attemptId, targetId, generation: target.generation, startedAt: handoff.startedAt,
      observedAt: evidence?.observedAt, status: 'healthy', packageName: recoveryPackageName,
      version: handoff.version, marker: recoveryMarker(handoff.version),
    }
    if (!updateTime(now) || !updateTime(expected.observedAt) ||
        expected.observedAt <= handoff.startedAt || expected.observedAt > now ||
        !isDeepStrictEqual(evidence, expected)) return false
    return journal.complete(handoff, expected, now)
  }

  return { begin, report, read: journal.get }
}
