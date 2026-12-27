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

function validAttempt(row, watch, index, rows) {
  const { state, started_at: startedAt } = row
  if (row.attempt !== index + 1 || row.attempt > 3 || !sameBinding(row, watch) ||
      !validStates.has(state) || (index < rows.length - 1 && state !== 'expired') ||
      !Number.isSafeInteger(row.sequence) || row.sequence <= watch.baseline_sequence ||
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
  const find = db.prepare('SELECT * FROM report_lease WHERE operation_id = ? ORDER BY attempt')

  return (saved, watch, now) => {
    if (!watch) return []
    if (!validWatch(watch, saved)) fail(503, 'unavailable')
    let rows
    try {
      rows = find.all(watch.operation_id)
    } catch (error) {
      if (error.code === 'ERR_OUT_OF_RANGE') fail(503, 'unavailable')
      throw error
    }
    if (rows.length === 0) return []

    if (!rows.every((row, index) => validAttempt(row, watch, index, rows))) fail(503, 'unavailable')

    const latest = rows.at(-1)
    const latestState = watch.state === 'waiting' ? settleLease(watch, latest, now) : latest.state
    return rows.map(row => ({
      attempt: row.attempt,
      state: row === latest ? latestState : row.state,
      sequence: row.sequence,
      claimedAt: row.claimed_at,
      startedAt: row.started_at,
      expiresAt: row.expires_at,
    }))
  }
}
