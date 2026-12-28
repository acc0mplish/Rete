import { isOperationId } from './receipts.mjs'
import { reportLeaseDeadline } from './report-lease.mjs'
import { fail } from './validation.mjs'

const stale = () => fail(409, 'stale-watch-batch')

function timestamp(value) {
  if (typeof value !== 'string' || value.length !== 24) return false
  const time = new Date(value)
  return Number.isFinite(time.getTime()) && time.toISOString() === value
}

export function createRetryLeaseCheck(db) {
  const findLeases = db.prepare(`
    SELECT attempt, id, generation, binding, request_id, sequence, state, claimed_at, started_at, expires_at
    FROM report_lease WHERE operation_id = ? ORDER BY attempt LIMIT 4
  `)
  const findAudit = db.prepare(`
    SELECT attempt, state, recorded_at
    FROM report_lease_audit WHERE operation_id = ? ORDER BY ordinal LIMIT 7
  `)

  return (row, now, finishedAt, baselineSequence) => {
    if (!Number.isSafeInteger(baselineSequence) || baselineSequence < 0) stale()
    if (!timestamp(now) || !timestamp(row.started_at) || !timestamp(row.expires_at) ||
        !timestamp(finishedAt) || finishedAt < row.started_at || finishedAt > row.expires_at ||
        finishedAt > now) stale()
    let leases, audit
    try {
      leases = findLeases.all(row.watch_id)
      audit = findAudit.all(row.watch_id)
    } catch (error) {
      if (error.code === 'ERR_OUT_OF_RANGE') stale()
      throw error
    }
    if (leases.length === 0 && audit.length === 0) return
    if (leases.length > 3 || audit.length !== leases.length * 2) stale()

    let previousEnd = row.started_at
    for (const [index, lease] of leases.entries()) {
      const { attempt, state, claimed_at: claimedAt, expires_at: expiresAt } = lease
      const claimed = audit[index * 2]
      const ended = audit[index * 2 + 1]
      if (attempt !== index + 1 || lease.id !== row.id || lease.generation !== row.generation ||
          lease.binding !== row.binding || lease.started_at !== null ||
          !isOperationId(lease.request_id) || !Number.isSafeInteger(lease.sequence) ||
          lease.sequence <= baselineSequence ||
          (state !== 'expired' && (state !== 'closed' || index !== leases.length - 1)) ||
          !timestamp(claimedAt) || claimedAt < previousEnd || claimedAt > finishedAt ||
          !timestamp(expiresAt) || claimedAt >= expiresAt || expiresAt !== reportLeaseDeadline(claimedAt, row) ||
          claimed.attempt !== attempt || claimed.state !== 'leased' || claimed.recorded_at !== claimedAt ||
          ended.attempt !== attempt || ended.state !== state || !timestamp(ended.recorded_at) ||
          ended.recorded_at < claimedAt || ended.recorded_at > now ||
          (state === 'expired' && (expiresAt > finishedAt || ended.recorded_at < expiresAt))) stale()
      previousEnd = ended.recorded_at
    }
  }
}
