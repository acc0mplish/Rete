import { isDeepStrictEqual } from 'node:util'
import { recheckUpdateBinding, matchesUpdateConfirmation } from './update-binding.mjs'
import { openUpdateExecution } from './update-execution.mjs'
import {
  summarizeUpdate, syntheticUpdateRoster, updateCampaignId, updateTarget, updateTime,
} from './update-preview.mjs'

function requireUpdate(condition, reason) {
  if (!condition) throw new Error(reason)
}

function unexpired(expiry, now) {
  return expiry === undefined || (updateTime(expiry) && now < expiry)
}

export function decideUpdateStage(stage, summary) {
  const { counts, outcomes, evidenceValid } = summary
  if (!evidenceValid || counts.unknown || counts.held || counts.canceled) return 'stop'
  if (stage === 1) {
    const firstStart = Math.min(...outcomes.map(row => row.startedAt))
    return outcomes.length === 5 && counts.success === 5 &&
      outcomes.every(row => row.observedAt - firstStart <= 15 * 60_000) ? 'expand' : 'stop'
  }
  const size = [20, 40, 47][stage - 2]
  if (outcomes.length !== size || counts.success + counts.failure !== size ||
      counts.success * 100 <= 95 * size || counts.failure * 100 >= 5 * size) return 'stop'
  return stage === 4 ? 'complete' : 'expand'
}

export function openSyntheticUpdateCampaign(db) {
  const liveChecks = new Map()
  db.exec(`
    CREATE TABLE IF NOT EXISTS main.synthetic_update_campaign (
      id TEXT PRIMARY KEY, roster TEXT NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS main.synthetic_update_attempt (
      id TEXT PRIMARY KEY, confirmation TEXT NOT NULL, cutoff TEXT
    ) STRICT;
    CREATE TABLE IF NOT EXISTS main.synthetic_update_expiry (
      id TEXT PRIMARY KEY REFERENCES synthetic_update_attempt(id), expires_at INTEGER
    ) STRICT;
    CREATE TABLE IF NOT EXISTS main.synthetic_update_check_started (
      id TEXT NOT NULL REFERENCES synthetic_update_attempt(id), prior INTEGER NOT NULL,
      PRIMARY KEY (id, prior)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS main.synthetic_update_recheck (
      id TEXT PRIMARY KEY REFERENCES synthetic_update_attempt(id), checked_at INTEGER NOT NULL
    ) STRICT;
  `)
  const execution = openUpdateExecution(db)
  transaction(() => {
    if (!db.prepare('SELECT 1 FROM main.synthetic_update_campaign WHERE id = ?').get(updateCampaignId)) {
      const saved = db.prepare('INSERT INTO main.synthetic_update_campaign VALUES (?, ?)')
        .run(updateCampaignId, JSON.stringify(syntheticUpdateRoster()))
      requireUpdate(saved.changes === 1, 'update-roster-unavailable')
    }
    roster()
  })
  function roster() {
    const saved = db.prepare('SELECT roster FROM main.synthetic_update_campaign WHERE id = ?')
      .get(updateCampaignId)?.roster
    requireUpdate(saved === JSON.stringify(syntheticUpdateRoster()), 'update-roster-unavailable')
    return JSON.parse(saved)
  }
  function readAttempt(id) {
    const row = db.prepare('SELECT confirmation, cutoff FROM main.synthetic_update_attempt WHERE id = ?')
      .get(id)
    return row && { confirmation: JSON.parse(row.confirmation), cutoff: JSON.parse(row.cutoff) }
  }
  function transaction(action) {
    db.exec('BEGIN IMMEDIATE')
    try {
      const result = action()
      db.exec('COMMIT')
      return result
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
  }
  function preview(stage, parentId = null) {
    requireUpdate(Number.isInteger(stage) && stage >= 1 && stage <= 4, 'update-stage-invalid')
    requireUpdate(parentId === null || typeof parentId === 'string', 'update-parent-invalid')
    const devices = roster().filter(device => device.stage === stage)
    const primaryId = `stage-${stage}`
    let id = primaryId
    let targets = devices
    if (parentId !== null) {
      const parent = readAttempt(parentId)
      requireUpdate(parent?.confirmation.stage === stage && parent.cutoff?.retryable,
        'update-parent-unavailable')
      id = `${parentId}/retry`
      const failures = new Set(parent.cutoff.outcomes.filter(row => row.status === 'failure')
        .map(row => row.id))
      targets = devices.filter(device => failures.has(device.id))
      requireUpdate(targets.length > 0 && targets.length === failures.size, 'update-retry-empty')
    } else if (stage > 1) {
      requireUpdate(readAttempt(`stage-${stage - 1}`)?.cutoff?.decision === 'expand',
        'update-stage-locked')
    }
    requireUpdate(!readAttempt(id), 'update-attempt-exists')
    return { campaignId: updateCampaignId, id, stage, parentId, targets: targets.map(updateTarget) }
  }
  function approve(stage, parentId, confirmation, live, now) {
    return transaction(() => {
      const plan = preview(stage, parentId)
      const limit = live?.expiresAt
      const predecessor = plan.parentId ?? (stage > 1 ? `stage-${stage - 1}` : null)
      requireUpdate(matchesUpdateConfirmation(plan, confirmation, now) && unexpired(limit, now) &&
        (predecessor === null || now >= readAttempt(predecessor).cutoff.at) &&
        recheckUpdateBinding(confirmation, roster(), live, now), 'update-confirmation-denied')
      const encoded = JSON.stringify(confirmation)
      const inserted = db.prepare('INSERT INTO main.synthetic_update_attempt VALUES (?, ?, NULL)')
        .run(plan.id, encoded)
      const saved = db.prepare('SELECT confirmation, cutoff FROM main.synthetic_update_attempt WHERE id = ?')
        .get(plan.id)
      requireUpdate(inserted.changes === 1 && saved?.confirmation === encoded && saved.cutoff === null &&
        !rejected(plan.id) && checkedAt(plan.id) === undefined && priorCheck(plan.id) === undefined,
        'update-approval-unavailable')
      const expiry = limit ?? null
      const pin = db.prepare('INSERT INTO main.synthetic_update_expiry VALUES (?, ?)').run(plan.id, expiry)
      requireUpdate(pin.changes === 1 && approvedExpiry(plan.id) === expiry, 'update-approval-unavailable')
      execution.pin(confirmation)
      return plan.id
    })
  }
  // An explicit null records a new unlimited approval. Legacy attempts lack a pin.
  function approvedExpiry(id) {
    return db.prepare('SELECT expires_at FROM main.synthetic_update_expiry WHERE id = ?').get(id)?.expires_at
  }
  function bindingMatches(id, attempt, confirmation, live, now, limit) {
    const expiry = approvedExpiry(id)
    if (expiry !== null && (!updateTime(expiry) || now >= expiry)) return false
    return Boolean(attempt && !attempt.cutoff && unexpired(limit, now) &&
      isDeepStrictEqual(confirmation, attempt.confirmation) &&
      recheckUpdateBinding(attempt.confirmation, roster(), live, now))
  }
  const { rejected } = execution
  function checkedAt(id) {
    return db.prepare('SELECT checked_at FROM main.synthetic_update_recheck WHERE id = ?')
      .get(id)?.checked_at
  }
  function priorCheck(id) {
    return db.prepare('SELECT prior FROM main.synthetic_update_check_started WHERE id = ? ORDER BY prior DESC LIMIT 1')
      .get(id)?.prior
  }
  function recheck(id, confirmation, live, now) {
    liveChecks.delete(id)
    // Commit the fence first. A crash or failed rejection must never roll back
    // to a previous positive recheck. Only this invocation may finish it.
    const pending = transaction(() => {
      const attempt = readAttempt(id)
      if (!attempt || attempt.cutoff || rejected(id) || execution.started(id)) return null
      const previous = checkedAt(id)
      const approved = attempt.confirmation.approvedAt
      if (previous !== undefined && (!updateTime(previous) || previous <= approved)) return null
      // Strictly increasing check times make each prior value a single-use token.
      const from = previous ?? approved
      if ((priorCheck(id) ?? -1) >= from) return null
      const started = db.prepare('INSERT INTO main.synthetic_update_check_started VALUES (?, ?)').run(id, from)
      requireUpdate(started.changes === 1 && priorCheck(id) === from && checkedAt(id) === previous,
        'update-recheck-unavailable')
      return { attempt, from, previous }
    })
    if (!pending) return false
    const accepted = transaction(() => {
      if (execution.started(id) || priorCheck(id) !== pending.from || checkedAt(id) !== pending.previous ||
          rejected(id) || !isDeepStrictEqual(readAttempt(id), pending.attempt)) return false
      const marker = db.prepare(`INSERT INTO main.synthetic_update_recheck VALUES (?, -1)
        ON CONFLICT(id) DO UPDATE SET checked_at = -1`).run(id)
      requireUpdate(marker.changes === 1 && checkedAt(id) === -1, 'update-rejection-unavailable')
      return true
    }) && transaction(() => {
      if (execution.started(id) || priorCheck(id) !== pending.from || checkedAt(id) !== -1 || rejected(id) ||
          !isDeepStrictEqual(readAttempt(id), pending.attempt)) return false
      const limit = live?.expiresAt
      if (updateTime(now) && now > pending.from &&
          bindingMatches(id, pending.attempt, confirmation, live, now, limit)) {
        const prior = approvedExpiry(id)
        const expiry = limit !== undefined && (prior === null || limit < prior) ? limit : prior
        if (expiry !== prior) {
          const pin = db.prepare('UPDATE main.synthetic_update_expiry SET expires_at = ? WHERE id = ?')
            .run(expiry, id)
          requireUpdate(pin.changes === 1, 'update-recheck-unavailable')
        }
        const saved = db.prepare(`UPDATE main.synthetic_update_recheck SET checked_at = ?
          WHERE id = ? AND checked_at = -1`).run(now, id)
        requireUpdate(saved.changes === 1 && approvedExpiry(id) === expiry && checkedAt(id) === now && !rejected(id) &&
          priorCheck(id) === pending.from && isDeepStrictEqual(readAttempt(id), pending.attempt),
          'update-recheck-unavailable')
        return true
      }
      execution.reject(id)
      requireUpdate(checkedAt(id) === -1, 'update-rejection-unavailable')
      return false
    })
    if (accepted) liveChecks.set(id, now)
    return accepted
  }
  function cutoff(id, confirmation, live, reports, now, preflight) {
    const localCheck = liveChecks.get(id)
    liveChecks.delete(id)
    const fresh = transaction(() => {
      const attempt = readAttempt(id)
      requireUpdate(attempt && !attempt.cutoff && updateTime(now) &&
        now >= Math.max(attempt.confirmation.approvedAt, checkedAt(id) ?? -1), 'update-cutoff-unavailable')
      return execution.start(id)
    })
    return transaction(() => {
      const attempt = readAttempt(id)
      requireUpdate(attempt && !attempt.cutoff, 'update-cutoff-unavailable')
      const checked = checkedAt(id)
      const from = updateTime(checked) ? checked : attempt.confirmation.approvedAt
      const targets = roster().filter(device =>
        attempt.confirmation.targets.some(target => target.id === device.id))
      const summary = summarizeUpdate(targets, reports, { from, cutoffAt: now, attemptId: id })
      const prior = priorCheck(id)
      const bindingValid = fresh && localCheck === checked && updateTime(checked) && updateTime(prior) &&
        checked > prior && prior >= attempt.confirmation.approvedAt &&
        !rejected(id) && bindingMatches(id, attempt, confirmation, live, now, live?.expiresAt) &&
        execution.matches(attempt.confirmation, preflight, now)
      if (!bindingValid) execution.reject(id)
      const retry = attempt.confirmation.parentId !== null
      const blocked = !bindingValid || !summary.evidenceValid ||
        summary.counts.unknown || summary.counts.held || summary.counts.canceled
      const decision = blocked ? 'stop' : retry ? 'retry-reviewed' :
        decideUpdateStage(attempt.confirmation.stage, summary)
      const result = { ...summary, at: now, decision,
        retryable: bindingValid && summary.evidenceValid && summary.counts.failure > 0 }
      const encoded = JSON.stringify(result)
      const saved = db.prepare('UPDATE main.synthetic_update_attempt SET cutoff = ? WHERE id = ? AND cutoff IS NULL')
        .run(encoded, id)
      requireUpdate(saved.changes === 1 &&
        db.prepare('SELECT cutoff FROM main.synthetic_update_attempt WHERE id = ?').get(id)?.cutoff === encoded,
        'update-cutoff-unavailable')
      return result
    })
  }
  return { roster, preview, readAttempt, approve, recheck, cutoff }
}
