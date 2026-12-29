import { fail } from './validation.mjs'

const terminalStates = new Set(['expired', 'closed', 'received', 'checking'])
const unavailable = () => fail(503, 'unavailable')

function timestamp(value) {
  if (typeof value !== 'string' || value.length !== 24) return false
  const time = new Date(value)
  return Number.isFinite(time.getTime()) && time.toISOString() === value
}

function requireAudit(audit, attempt, state) {
  if (audit?.attempt !== attempt || audit.state !== state ||
      !Number.isSafeInteger(audit.ordinal) || !timestamp(audit.recorded_at)) unavailable()
  return audit.recorded_at
}

export function createAttemptEvidence(db) {
  const findAudit = db.prepare(`
    SELECT ordinal, attempt, state, recorded_at
    FROM report_lease_audit WHERE operation_id = ? ORDER BY ordinal LIMIT 10
  `)

  return (watch, rows) => {
    let audits
    try {
      audits = findAudit.all(watch.operation_id)
    } catch (error) {
      if (error.code === 'ERR_OUT_OF_RANGE') unavailable()
      throw error
    }

    if (rows.length > 3 || audits.length === 10) unavailable()

    let nextAudit = 0
    for (const [index, row] of rows.entries()) {
      const { attempt, state, claimed_at: claimedAt, started_at: startedAt, expires_at: expiresAt } = row
      if (attempt !== index + 1 || requireAudit(audits[nextAudit++], attempt, 'leased') !== claimedAt) {
        unavailable()
      }

      if (startedAt !== null && requireAudit(audits[nextAudit++], attempt, 'started') !== startedAt) {
        unavailable()
      }
      if (state === 'leased' || state === 'started') continue
      if (!terminalStates.has(state)) unavailable()

      // A checking attempt can retain an expiry recorded before the clock reversed.
      if (state === 'checking' && startedAt === null && audits[nextAudit]?.state === 'expired') {
        if (requireAudit(audits[nextAudit++], attempt, 'expired') < expiresAt) unavailable()
      }

      const endedAt = requireAudit(audits[nextAudit++], attempt, state)
      if (state === 'expired') {
        const next = rows[index + 1]
        if (endedAt < expiresAt || (next && endedAt > next.claimed_at)) unavailable()
      }
      if (state === 'received' && endedAt !== watch.finished_at) unavailable()
    }

    if (nextAudit !== audits.length) unavailable()
  }
}
