import { fail } from './validation.mjs'

const windowMs = 300_000
const confirmationMs = 30_000

export const unavailable = () => fail(503, 'unavailable')
export const validPool = pool => Number.isSafeInteger(pool) && pool >= 1 && pool <= 65535
const validSequence = sequence => Number.isSafeInteger(sequence) && sequence > 0

export function timestamp(value) {
  const time = typeof value === 'string' ? Date.parse(value) : NaN
  if (!Number.isFinite(time) || new Date(time).toISOString() !== value) unavailable()
  return time
}

export function incidentContext(saved, outage, outages) {
  const revision = saved.report_control_revision
  const suspended = saved.report_suspended
  if (revision === null ? suspended !== null :
    !validSequence(revision) || (suspended !== 0 && suspended !== 1)) unavailable()
  if (!outage || (outage.active !== 0 && outage.active !== 1) ||
      typeof outage.generation !== 'string' || !outage.generation) unavailable()
  return {
    control_revision: revision ?? 0,
    outage_generation: outage.generation,
    blocked: suspended === 1 ? 'suspended' :
      outage.active === 1 || outages.has(saved.site) ? 'outage' : null,
  }
}

export function verifyIncidentSample(row, sample) {
  if (!sample && row.state === 'unknown') return
  if (!sample || sample.binding !== row.binding || sample.pool !== row.pool ||
      sample.sequence !== row.sequence || sample.received_at !== row.received_at ||
      sample.status !== (row.state === 'failed' ? 'failed' : 'ok')) unavailable()
}

export function incidentTime(row, saved, pool) {
  const received = timestamp(row.received_at)
  const failed = timestamp(row.last_failure_at)
  if (row.binding !== saved.binding || !validPool(pool) || row.pool !== pool ||
      !validSequence(row.sequence) || row.sequence !== saved.sequence ||
      row.received_at !== saved.received_at || failed > received ||
      !Number.isSafeInteger(row.control_revision) || row.control_revision < 0 ||
      typeof row.outage_generation !== 'string' || !row.outage_generation) unavailable()
  if (row.state === 'confirming') {
    const first = timestamp(row.first_ok_at)
    if (first < failed || first > received || received - first >= confirmationMs) unavailable()
  } else if (row.first_ok_at !== null || !['failed', 'unknown'].includes(row.state) ||
      (row.state === 'failed' && failed !== received)) unavailable()
  return received
}

function sameContext(row, context) {
  return row.control_revision === context.control_revision && row.outage_generation === context.outage_generation
}

export function projectIncident(row, received, now, context) {
  if (!Number.isSafeInteger(now) || received > now || row.control_revision > context.control_revision) unavailable()
  if (context.blocked) return context.blocked
  if (now - received >= windowMs || !sameContext(row, context)) return 'unknown'
  return row.state
}

export function nextIncident(row, saved, pool, sequence, receivedAt, status, context) {
  const received = timestamp(receivedAt)
  const previous = row ? incidentTime(row, saved, pool) : null
  if (!validSequence(sequence) || sequence <= saved.sequence ||
      (row && (received < previous || row.control_revision > context.control_revision))) unavailable()
  if (!row && status !== 'failed') return null

  const next = {
    binding: saved.binding, pool, sequence, received_at: receivedAt,
    last_failure_at: status === 'failed' ? receivedAt : row.last_failure_at,
    control_revision: context.control_revision, outage_generation: context.outage_generation,
    state: status === 'failed' ? 'failed' : 'unknown', first_ok_at: null,
  }
  if (status !== 'ok' || context.blocked) return next

  const first = row.state === 'confirming' && sameContext(row, context) &&
    sequence === row.sequence + 1 && received - previous < windowMs ? row.first_ok_at : receivedAt
  const elapsed = received - timestamp(first)
  if (elapsed >= confirmationMs && elapsed < windowMs) return null
  next.state = 'confirming'
  next.first_ok_at = elapsed < windowMs ? first : receivedAt
  return next
}
