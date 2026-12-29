import { createAttemptEvidence } from './attempt-evidence.mjs'
import { isOperationId } from './receipts.mjs'
import { reportLeaseDeadline } from './report-lease.mjs'
import { fail } from './validation.mjs'

const validStates = new Set(['leased', 'started', 'expired', 'closed', 'checking', 'received'])

function timestamp(value) {
  if (typeof value !== 'string' || value.length !== 24) return false
  const time = new Date(value)
  return Number.isFinite(time.getTime()) && time.toISOString() === value
}

function sameBinding(row, saved) {
  return row.id === saved.id && row.generation === saved.generation && row.binding === saved.binding
}

function validWatch(watch, saved) {
  const { state, baseline_sequence: baseline, sequence, finished_at: finishedAt } = watch
  if (!sameBinding(watch, saved) || !isOperationId(watch.operation_id) ||
      !Number.isSafeInteger(baseline) || baseline < 0 || !Number.isSafeInteger(saved.sequence) ||
      baseline > saved.sequence || !timestamp(watch.started_at) || !timestamp(watch.expires_at) ||
      Date.parse(watch.expires_at) - Date.parse(watch.started_at) !== 900_000) return false

  if (state === 'waiting') return baseline === saved.sequence && finishedAt === null && sequence === null
  if (state === 'expired') return finishedAt === watch.expires_at && sequence === null
  if (!timestamp(finishedAt) || finishedAt < watch.started_at || finishedAt >= watch.expires_at) return false
  if (state === 'received') return Number.isSafeInteger(sequence) && baseline < sequence && sequence <= saved.sequence
  return (state === 'cancelled' || state === 'interrupted') && sequence === null
}

function validWatchAudit(watch, audits) {
  const waiting = watch.state === 'waiting'
  if (audits.length !== (waiting ? 1 : 2) || !audits.every(row =>
    sameBinding(row, watch) && Number.isSafeInteger(row.ordinal) && timestamp(row.recorded_at))) return false

  const [start, end] = audits
  if (start.state !== 'waiting' || start.actor !== watch.actor_hash ||
      start.sequence !== null || start.recorded_at !== watch.started_at) return false
  if (waiting) return true

  const actor = watch.state === 'cancelled' ? watch.actor_hash : 'system'
  if (end.ordinal <= start.ordinal || end.state !== watch.state ||
      end.actor !== actor || end.sequence !== watch.sequence) return false
  if (watch.state === 'expired') return end.recorded_at >= watch.expires_at
  if (watch.state === 'interrupted' && end.recorded_at < watch.started_at) {
    return watch.finished_at === watch.started_at
  }
  return end.recorded_at === watch.finished_at
}

function validAttempt(row, watch, index, rows) {
  const { state, started_at: startedAt } = row
  if (row.attempt !== index + 1 || row.attempt > 3 || !sameBinding(row, watch) ||
      !validStates.has(state) || (index < rows.length - 1 && state !== 'expired') ||
      !isOperationId(row.request_id) || !Number.isSafeInteger(row.sequence) || row.sequence <= watch.baseline_sequence ||
      !timestamp(row.claimed_at) || row.claimed_at < (index ? rows[index - 1].expires_at : watch.started_at) ||
      row.claimed_at >= watch.expires_at || row.expires_at !== reportLeaseDeadline(row.claimed_at, watch)) return false

  if (startedAt !== null) {
    if (!['started', 'received', 'checking'].includes(state) ||
        !timestamp(startedAt) || startedAt < row.claimed_at || startedAt >= row.expires_at) return false
  } else if (state === 'started' || state === 'received') return false

  if (state === 'leased' || state === 'started') return watch.state === 'waiting'
  if (state === 'closed') return watch.state !== 'waiting'
  if (state === 'received') {
    return watch.state === 'received' && watch.sequence === row.sequence &&
      watch.finished_at >= startedAt && watch.finished_at < row.expires_at
  }
  return true
}

export function createWatchAttempts(db, settleLease) {
  const find = db.prepare('SELECT * FROM report_lease WHERE operation_id = ? ORDER BY attempt LIMIT 4')
  const findWatchAudit = db.prepare(`
    SELECT ordinal, id, generation, binding, actor, state, recorded_at, sequence
    FROM report_watch_audit WHERE operation_id = ? ORDER BY ordinal LIMIT 3
  `)
  const checkEvidence = createAttemptEvidence(db)

  function read(saved, watch, now) {
    if (!watch) return []
    if (!validWatch(watch, saved) || !validWatchAudit(watch, findWatchAudit.all(watch.operation_id))) {
      fail(503, 'unavailable')
    }
    let rows = find.all(watch.operation_id)
    if (rows.length > 3 || !rows.every((row, index) => validAttempt(row, watch, index, rows))) {
      fail(503, 'unavailable')
    }

    const latest = rows.at(-1)
    if (latest && watch.state === 'waiting') {
      const state = settleLease(watch, latest, now)
      if (state !== latest.state) {
        const settled = find.all(watch.operation_id)
        if (settled.length !== rows.length || !rows.every((row, index) =>
          Object.entries(row).every(([key, value]) =>
            settled[index][key] === (row === latest && key === 'state' ? state : value)))) {
          fail(503, 'unavailable')
        }
        rows = settled
      }
    }

    checkEvidence(watch, rows)
    return rows.map(row => ({
      attempt: row.attempt,
      state: row.state,
      sequence: row.sequence,
      claimedAt: row.claimed_at,
      startedAt: row.started_at,
      expiresAt: row.expires_at,
    }))
  }

  return (saved, watch, now) => {
    try {
      return read(saved, watch, now)
    } catch (error) {
      if (error.code === 'ERR_OUT_OF_RANGE') fail(503, 'unavailable')
      throw error
    }
  }
}
