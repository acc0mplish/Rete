import { createPublicKey, verify } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { updateArtifactPin, updateArtifactPolicy } from './update-artifact.mjs'
import { recheckUpdateBinding, syntheticUpdateAuthority } from './update-binding.mjs'
import { openSyntheticUpdateCampaign } from './update-decision.mjs'
import { verifiedUpdatePreflight } from './update-preflight.mjs'
import { updateCampaignId, updateRowsById, updateTarget, updateTime } from './update-preview.mjs'
import { decodeUpdateRecoveryRow, openUpdateRecoveryJournal } from './update-recovery-journal.mjs'
import { hasDuplicateJsonKeys } from './validation.mjs'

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

const handoffFields = new Set([
  'attemptId', 'cutoffAt', 'targetId', 'generation', 'policy', 'direction', 'packageName',
  'version', 'installedVersion', 'allowDowngrade', 'approvedAt', 'expiresAt', 'validUntil',
  'startedAt', 'channel',
])

function plainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function validRecoveryRecord(handoff, report) {
  if (!plainObject(handoff)) return false
  const keys = Object.keys(handoff)
  if (keys.length !== handoffFields.size || keys.some(key => !handoffFields.has(key))) return false
  const {
    attemptId, targetId, cutoffAt, generation, policy, direction, packageName,
    version, installedVersion, allowDowngrade, approvedAt, expiresAt, validUntil,
    startedAt, channel,
  } = handoff
  if (typeof attemptId !== 'string' || attemptId.length === 0 ||
      typeof targetId !== 'string' || targetId.length === 0 ||
      !updateTime(cutoffAt) || !updateTime(generation) ||
      !updateTime(approvedAt) || !updateTime(expiresAt) || !updateTime(validUntil) ||
      !updateTime(startedAt)) return false
  if (!plainObject(policy) || Object.keys(policy).length === 0 ||
      Object.values(policy).some(value => typeof value !== 'string' || value.length === 0)) return false
  if (typeof direction !== 'string' || !Object.hasOwn(choices, direction) ||
      version !== choices[direction] || packageName !== recoveryPackageName) return false
  if (!(installedVersion === '2' ||
      (direction === 'rollforward' && installedVersion === '1'))) return false
  if (allowDowngrade !== (direction === 'rollback')) return false
  if (channel !== 'package' && channel !== 'manual') return false
  if (approvedAt < cutoffAt || startedAt <= cutoffAt || approvedAt > startedAt ||
      startedAt >= expiresAt || validUntil > expiresAt || startedAt >= validUntil) return false
  if (report === null) return true
  if (!plainObject(report)) return false
  const expected = {
    attemptId, targetId, generation, startedAt, observedAt: report.observedAt, status: 'healthy',
    packageName, version, marker: recoveryMarker(version),
  }
  return updateTime(report.observedAt) && report.observedAt > startedAt &&
    report.observedAt < expiresAt && report.observedAt < validUntil &&
    isDeepStrictEqual(report, expected)
}

function indexRows(rows) {
  if (!Array.isArray(rows) || rows.length === 0) return null
  const ids = []
  for (const row of rows) {
    if (!row || typeof row !== 'object' || Array.isArray(row) ||
        typeof row.id !== 'string' || row.id.length === 0) return null
    ids.push(row.id)
  }
  return updateRowsById(rows, ids.map(id => ({ id })), true)
}

function strictCutoff(attempt) {
  if (!attempt || typeof attempt !== 'object' || Array.isArray(attempt)) return null
  const { confirmation, cutoff } = attempt
  if (!confirmation || typeof confirmation !== 'object' || Array.isArray(confirmation) ||
      !cutoff || typeof cutoff !== 'object' || Array.isArray(cutoff)) return null
  if (cutoff.retryable !== true || cutoff.evidenceValid !== true) return null
  const targets = indexRows(confirmation.targets)
  const outcomes = indexRows(cutoff.outcomes)
  if (!targets || !outcomes || targets.size !== outcomes.size) return null
  for (const id of targets.keys()) if (!outcomes.has(id)) return null
  const counts = cutoff.counts
  if (!counts || typeof counts !== 'object' || Array.isArray(counts)) return null
  const tally = { success: 0, failure: 0, unknown: 0, held: 0, canceled: 0 }
  for (const outcome of outcomes.values()) {
    if (typeof outcome.status !== 'string' || !Object.hasOwn(tally, outcome.status)) return null
    tally[outcome.status]++
  }
  if (Object.keys(counts).length !== Object.keys(tally).length ||
      Object.entries(tally).some(([status, count]) => counts[status] !== count)) return null
  return { targets, outcomes }
}

function strictStoredAttempt(text) {
  if (typeof text !== 'string' || hasDuplicateJsonKeys(text)) return null
  try {
    const value = JSON.parse(text)
    return plainObject(value) ? value : null
  } catch {
    return null
  }
}

function historicalTarget(attempt, attemptId, targetId, handoff) {
  if (!plainObject(attempt) || !plainObject(attempt.confirmation) ||
      !plainObject(attempt.cutoff)) return false
  const { confirmation, cutoff } = attempt
  if (confirmation.id !== attemptId || !updateTime(cutoff.at) ||
      cutoff.at !== handoff.cutoffAt ||
      confirmation.campaignId !== updateCampaignId ||
      confirmation.approval?.campaignId !== updateCampaignId ||
      !updateTime(confirmation.approvedAt) || confirmation.approvedAt > cutoff.at) return false
  const { stage, parentId } = confirmation
  if (!Number.isInteger(stage) || stage < 1 || stage > 4) return false
  const base = `stage-${stage}`
  if (typeof attemptId !== 'string' || !attemptId.startsWith(base)) return false
  const remainder = attemptId.slice(base.length)
  if (remainder !== '' && !/^(?:\/retry)+$/.test(remainder)) return false
  if (remainder === '') {
    if (parentId !== null) return false
  } else if (parentId !== attemptId.slice(0, -'/retry'.length)) return false
  const indexed = strictCutoff(attempt)
  if (!indexed) return false
  const target = indexed.targets.get(targetId)
  const outcome = indexed.outcomes.get(targetId)
  if (!plainObject(target) || !outcome || outcome.status !== 'failure' ||
      handoff.generation !== target.generation) return false
  const policy = updateArtifactPolicy(target)
  return Boolean(policy) && isDeepStrictEqual(handoff.policy, policy)
}

export function readRecoveryHistory(db, attemptId, targetId) {
  if (!plainObject(db) || typeof db.prepare !== 'function' ||
      typeof attemptId !== 'string' || attemptId.length === 0 ||
      typeof targetId !== 'string' || targetId.length === 0) {
    throw new Error('update-recovery-journal-unavailable')
  }
  const journalTable = db.prepare(`SELECT 1 AS found FROM main.sqlite_master
    WHERE type = 'table' AND name = 'synthetic_update_recovery'`).get()
  if (journalTable === undefined) return undefined
  const row = db.prepare(`SELECT handoff, report FROM main.synthetic_update_recovery
    WHERE attempt_id = ? AND target_id = ?`).get(attemptId, targetId)
  if (row === undefined) return undefined
  const record = decodeUpdateRecoveryRow(row, attemptId, targetId, validRecoveryRecord)
  const attemptTable = db.prepare(`SELECT 1 AS found FROM main.sqlite_master
    WHERE type = 'table' AND name = 'synthetic_update_attempt'`).get()
  if (attemptTable === undefined) throw new Error('update-recovery-journal-unavailable')
  const stored = db.prepare(`SELECT confirmation, cutoff FROM main.synthetic_update_attempt
    WHERE id = ?`).get(attemptId)
  if (!plainObject(stored)) throw new Error('update-recovery-journal-unavailable')
  const attempt = {
    confirmation: strictStoredAttempt(stored.confirmation),
    cutoff: strictStoredAttempt(stored.cutoff),
  }
  if (!historicalTarget(attempt, attemptId, targetId, record.handoff)) {
    throw new Error('update-recovery-journal-unavailable')
  }
  return record
}

export function openSyntheticUpdateRecovery(db) {
  const campaign = openSyntheticUpdateCampaign(db)
  function canonicalAttempt(attempt, attemptId) {
    const confirmation = attempt?.confirmation
    if (!confirmation || typeof confirmation !== 'object' || Array.isArray(confirmation)) return false
    const { stage, parentId } = confirmation
    if (!Number.isInteger(stage) || stage < 1 || stage > 4) return false
    if (parentId === null) {
      if (attemptId !== `stage-${stage}`) return false
      if (stage > 1) {
        try {
          if (campaign.readAttempt(`stage-${stage - 1}`)?.cutoff?.decision !== 'expand') return false
        } catch {
          return false
        }
      }
      return true
    }
    if (typeof parentId !== 'string' || parentId.length === 0 ||
        attemptId !== `${parentId}/retry`) return false
    try {
      const parent = campaign.readAttempt(parentId)
      return parent?.confirmation?.stage === stage && parent?.cutoff?.retryable === true
    } catch {
      return false
    }
  }
  function attemptTarget(attempt, attemptId, targetId, roster) {
    if (!attempt || typeof attempt !== 'object' || Array.isArray(attempt)) return null
    const { confirmation, cutoff } = attempt
    if (!confirmation || typeof confirmation !== 'object' || Array.isArray(confirmation) ||
        !cutoff || typeof cutoff !== 'object' || Array.isArray(cutoff) ||
        confirmation.id !== attemptId ||
        confirmation.campaignId !== updateCampaignId ||
        confirmation.approval?.campaignId !== updateCampaignId ||
        !updateTime(confirmation.approvedAt) || !updateTime(cutoff.at) ||
        confirmation.approvedAt > cutoff.at ||
        !canonicalAttempt(attempt, attemptId)) return null
    const authority = syntheticUpdateAuthority()
    if (!isDeepStrictEqual(confirmation.session, authority.session) ||
        !isDeepStrictEqual(confirmation.approval, authority.approval)) return null
    const indexed = strictCutoff(attempt)
    if (!indexed) return null
    const target = indexed.targets.get(targetId)
    const outcome = indexed.outcomes.get(targetId)
    if (!target || !outcome || outcome.status !== 'failure') return null
    if (!Array.isArray(roster)) return null
    const rosterIndex = indexRows(roster)
    if (!rosterIndex) return null
    const stageIds = new Set()
    for (const device of rosterIndex.values()) {
      if (device.stage === confirmation.stage) stageIds.add(device.id)
    }
    if (stageIds.size === 0) return null
    for (const [id, entry] of indexed.targets) {
      const device = rosterIndex.get(id)
      if (!device || device.stage !== confirmation.stage ||
          !isDeepStrictEqual(updateTarget(device), entry)) return null
    }
    if (confirmation.parentId === null) {
      if (indexed.targets.size !== stageIds.size ||
          [...indexed.targets.keys()].some(id => !stageIds.has(id))) return null
    } else {
      if (typeof confirmation.parentId !== 'string' || confirmation.parentId.length === 0) return null
      let parent
      try {
        parent = campaign.readAttempt(confirmation.parentId)
      } catch {
        return null
      }
      if (!parent || parent.confirmation?.stage !== confirmation.stage ||
          parent.cutoff?.retryable !== true) return null
      const parentIndexed = strictCutoff(parent)
      if (!parentIndexed) return null
      const failed = new Set()
      for (const [id, row] of parentIndexed.outcomes) {
        if (row.status === 'failure') failed.add(id)
      }
      if (failed.size === 0 || failed.size !== indexed.targets.size ||
          [...indexed.targets.keys()].some(id => !failed.has(id))) return null
    }
    if (campaign.recoveryAuthority(attemptId, attempt) !== true) return null
    return target
  }
  function resolveTarget(attempt, attemptId, targetId, handoff) {
    if (!attempt || !handoff || typeof handoff !== 'object' || Array.isArray(handoff)) return null
    const { confirmation, cutoff } = attempt
    if (!confirmation || typeof confirmation !== 'object' || Array.isArray(confirmation) ||
        !cutoff || typeof cutoff !== 'object' || Array.isArray(cutoff) ||
        confirmation.id !== attemptId ||
        handoff.attemptId !== attemptId || handoff.targetId !== targetId ||
        !updateTime(cutoff.at) || cutoff.at !== handoff.cutoffAt) return null
    let roster
    try {
      roster = campaign.roster()
    } catch {
      return null
    }
    const target = attemptTarget(attempt, attemptId, targetId, roster)
    const policy = target && updateArtifactPolicy(target)
    if (!target || !policy || handoff.generation !== target.generation ||
        !isDeepStrictEqual(handoff.policy, policy) ||
        !validRecoveryRecord(handoff, null)) return null
    return target
  }
  function authorized(handoff, now) {
    if (!handoff || typeof handoff !== 'object' || Array.isArray(handoff) ||
        typeof handoff.attemptId !== 'string') return false
    const saved = campaign.approvedExpiry(handoff.attemptId)
    if (!(updateTime(now) && (saved === null || (updateTime(saved) && now < saved)) &&
        updateTime(handoff.validUntil) && now < handoff.validUntil &&
        updateTime(handoff.expiresAt) && now < handoff.expiresAt)) return false
    let attempt
    try {
      attempt = campaign.readAttempt(handoff.attemptId)
    } catch {
      return false
    }
    return Boolean(resolveTarget(attempt, handoff.attemptId, handoff.targetId, handoff))
  }
  const journal = openUpdateRecoveryJournal(db, authorized, validRecoveryRecord)

  function begin(attemptId, targetId, live, now, readPreflight, channelAvailable = false) {
    let attempt
    let roster
    let persisted
    try {
      attempt = campaign.readAttempt(attemptId)
      roster = campaign.roster()
      persisted = journal.get(attemptId, targetId)
    } catch {
      return null
    }
    const target = attemptTarget(attempt, attemptId, targetId, roster)
    if (!target || !updateTime(now) || now <= attempt.cutoff.at || persisted ||
        !recheckUpdateBinding(attempt.confirmation, roster, live, now)) return null

    const saved = campaign.approvedExpiry(attemptId)
    const limit = live.expiresAt
    if (saved !== null && (!updateTime(saved) || now >= saved)) return null
    if (limit !== undefined && (!updateTime(limit) || now >= limit)) return null

    let scope
    const rows = verifiedUpdatePreflight({ id: attemptId, targets: [target] }, readPreflight, now, row => {
      scope = approvedPackage(attempt, target, row, now)
      return Boolean(scope)
    })
    let currentAttempt
    let currentRoster
    try {
      currentAttempt = campaign.readAttempt(attemptId)
      currentRoster = campaign.roster()
    } catch {
      return null
    }
    const currentTarget = attemptTarget(currentAttempt, attemptId, targetId, currentRoster)
    if (!rows || !currentTarget || !isDeepStrictEqual(currentAttempt, attempt) ||
        !isDeepStrictEqual(currentTarget, target) ||
        !recheckUpdateBinding(currentAttempt.confirmation, currentRoster, live, now) ||
        live.expiresAt !== limit || campaign.approvedExpiry(attemptId) !== saved) return null
    const handoff = {
      ...scope, validUntil: Math.min(scope.expiresAt, saved ?? Infinity, limit ?? Infinity),
      startedAt: now, channel: channelAvailable === true ? 'package' : 'manual',
    }
    return journal.start(handoff) ? handoff : null
  }

  function report(attemptId, targetId, evidence, now) {
    let record
    let attempt
    try {
      record = journal.get(attemptId, targetId)
      attempt = campaign.readAttempt(attemptId)
    } catch {
      return false
    }
    if (!record || record.report) return false
    const target = resolveTarget(attempt, attemptId, targetId, record.handoff)
    if (!target) return false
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

  function savedTarget(attempt, handoff) {
    if (!plainObject(attempt) || !plainObject(handoff) || !plainObject(attempt.cutoff) ||
        !plainObject(attempt.confirmation) || !Array.isArray(attempt.confirmation.targets) ||
        !updateTime(attempt.cutoff.at) || attempt.cutoff.at !== handoff.cutoffAt ||
        !validRecoveryRecord(handoff, null)) return false
    return attempt.confirmation.targets.some(entry => {
      if (!plainObject(entry) || entry.id !== handoff.targetId ||
          entry.generation !== handoff.generation) return false
      const policy = updateArtifactPolicy(entry)
      return Boolean(policy) && isDeepStrictEqual(handoff.policy, policy)
    })
  }

  function read(attemptId, targetId) {
    const record = journal.get(attemptId, targetId)
    if (record === undefined) return undefined
    let attempt
    try {
      attempt = campaign.readAttempt(attemptId)
    } catch {
      throw new Error('update-recovery-journal-unavailable')
    }
    if (!savedTarget(attempt, record.handoff)) {
      throw new Error('update-recovery-journal-unavailable')
    }
    return record
  }

  return { begin, report, read }
}
