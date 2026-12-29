import { createAttemptEvidence } from './attempt-evidence.mjs'
import { isOperationId } from './receipts.mjs'
import { fail } from './validation.mjs'

const unavailable = () => fail(503, 'unavailable')

function timestamp(value) {
  if (typeof value !== 'string' || value.length !== 24) return false
  const time = new Date(value)
  return Number.isFinite(time.getTime()) && time.toISOString() === value
}

function sameBinding(row, expected) {
  return row.id === expected.id && row.generation === expected.generation &&
    row.binding === expected.binding
}

function requireClaim(lease, watch, index, previousEnd, deadline) {
  const { claimed_at: claimedAt, expires_at: expiresAt } = lease
  if (lease.attempt !== index + 1 || !sameBinding(lease, watch) ||
      !isOperationId(lease.request_id) || !Number.isSafeInteger(lease.sequence) ||
      lease.sequence <= watch.baseline_sequence || !timestamp(claimedAt) ||
      claimedAt < previousEnd || claimedAt >= watch.expires_at ||
      !timestamp(expiresAt) || expiresAt !== deadline(claimedAt, watch)) unavailable()
}

export function createLeaseResultCheck(db, deadline) {
  const checkEvidence = createAttemptEvidence(db)
  const attempts = db.prepare('SELECT * FROM report_lease WHERE operation_id = ? ORDER BY attempt LIMIT 4')
  const audits = db.prepare(`
    SELECT id, generation, binding, actor, state, recorded_at, sequence
    FROM report_watch_audit WHERE operation_id = ? ORDER BY ordinal LIMIT 3
  `)

  return (watch, now, sequence) => {
    const history = audits.all(watch.operation_id)
    const [waiting, result] = history
    if (!timestamp(watch.started_at) || !timestamp(watch.expires_at) ||
        Date.parse(watch.expires_at) - Date.parse(watch.started_at) !== 900_000 ||
        !Number.isSafeInteger(watch.baseline_sequence) || watch.baseline_sequence < 0 ||
        !timestamp(now) || now < watch.started_at || now >= watch.expires_at ||
        history.length !== 2 || !sameBinding(waiting, watch) || !sameBinding(result, watch) ||
        waiting.state !== 'waiting' || waiting.actor !== watch.actor_hash ||
        waiting.recorded_at !== watch.started_at || waiting.sequence !== null ||
        result.state !== 'received' || result.actor !== 'system' ||
        result.recorded_at !== now || result.sequence !== sequence) unavailable()

    const rows = attempts.all(watch.operation_id)
    // An empty or truncated lease history can still have independent audit entries.
    checkEvidence(watch, rows)
    let previousEnd = watch.started_at
    for (const [index, row] of rows.entries()) {
      requireClaim(row, watch, index, previousEnd, deadline)
      if (index < rows.length - 1 && row.state !== 'expired') unavailable()
      if (row.state === 'started' || (row.state === 'checking' && row.started_at !== null)) {
        if (!timestamp(row.started_at) || row.started_at < row.claimed_at ||
            row.started_at >= row.expires_at) unavailable()
      } else if (!['leased', 'expired', 'checking'].includes(row.state) || row.started_at !== null) unavailable()
      previousEnd = row.expires_at
    }
    return rows.at(-1)
  }
}

export function requireWaitingWatch(watch, saved, now) {
  const { started_at: startedAt, expires_at: watchExpiry, baseline_sequence: baseline } = watch
  if (watch.state !== 'waiting' || !sameBinding(watch, saved) ||
      !Number.isSafeInteger(watch.generation) || watch.generation < 1 ||
      !isOperationId(watch.operation_id) || !Number.isSafeInteger(baseline) ||
      baseline < 0 || baseline !== saved.sequence || watch.finished_at !== null ||
      watch.sequence !== null || !timestamp(startedAt) || !timestamp(watchExpiry) ||
      Date.parse(watchExpiry) - Date.parse(startedAt) !== 900_000 ||
      !timestamp(now) || now < startedAt || now >= watchExpiry) unavailable()
}

export function createLeaseHistoryCheck(db, deadline) {
  const findWatchAudit = db.prepare(`
    SELECT ordinal, id, generation, binding, actor, state, recorded_at, sequence
    FROM report_watch_audit WHERE operation_id = ? ORDER BY ordinal LIMIT 2
  `)
  const findLeases = db.prepare(`
    SELECT attempt, id, generation, binding, request_id, sequence, state, claimed_at, started_at, expires_at
    FROM report_lease WHERE operation_id = ? ORDER BY attempt LIMIT 4
  `)
  const findLeaseAudit = db.prepare(`
    SELECT ordinal, attempt, state, recorded_at
    FROM report_lease_audit WHERE operation_id = ? ORDER BY ordinal LIMIT 7
  `)

  return (watch, saved, now) => {
    requireWaitingWatch(watch, saved, now)
    const startedAt = watch.started_at

    let watchAudit, leases, leaseAudit
    try {
      watchAudit = findWatchAudit.all(watch.operation_id)
      leases = findLeases.all(watch.operation_id)
      leaseAudit = findLeaseAudit.all(watch.operation_id)
    } catch (error) {
      if (error.code === 'ERR_OUT_OF_RANGE') unavailable()
      throw error
    }

    const [waiting] = watchAudit
    if (watchAudit.length !== 1 || !sameBinding(waiting, watch) ||
        waiting.state !== 'waiting' || waiting.actor !== watch.actor_hash ||
        waiting.recorded_at !== startedAt || waiting.sequence !== null ||
        leases.length > 3) unavailable()

    let nextAudit = 0
    let previousEnd = startedAt
    for (const [index, lease] of leases.entries()) {
      const { attempt, state, claimed_at: claimedAt, expires_at: expiresAt } = lease
      const claimed = leaseAudit[nextAudit++]
      requireClaim(lease, watch, index, previousEnd, deadline)
      if (lease.started_at !== null || claimedAt > now ||
          claimed?.attempt !== attempt || claimed.state !== 'leased' ||
          claimed.recorded_at !== claimedAt) unavailable()

      if (state === 'expired') {
        const expired = leaseAudit[nextAudit++]
        if (expired?.attempt !== attempt || expired.state !== 'expired' ||
            !timestamp(expired.recorded_at) || expired.recorded_at < expiresAt ||
            expired.recorded_at > now) unavailable()
        previousEnd = expired.recorded_at
      } else if (state !== 'leased' || index !== leases.length - 1 || expiresAt <= now) {
        unavailable()
      }
    }
    if (nextAudit !== leaseAudit.length) unavailable()
  }
}
