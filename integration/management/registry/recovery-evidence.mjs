import { fail } from './validation.mjs'

const reportDelayMs = 180_000

function parseTimestamp(value) {
  if (typeof value !== 'string' || value.length !== 24) fail(503, 'unavailable')
  const time = Date.parse(value)
  if (!Number.isFinite(time) || new Date(time).toISOString() !== value) fail(503, 'unavailable')
  return time
}

export function assertRecoveryEvidence({ previousAt, firstAt, confirmedAt }, receivedAt) {
  const received = parseTimestamp(receivedAt)
  if (previousAt === null && firstAt === null && confirmedAt === null) return

  const previous = parseTimestamp(previousAt)
  const first = parseTimestamp(firstAt)
  if (first - previous <= reportDelayMs) fail(503, 'unavailable')
  if (confirmedAt === null) {
    if (firstAt !== receivedAt) fail(503, 'unavailable')
    return
  }

  const confirmed = parseTimestamp(confirmedAt)
  if (confirmed < first || confirmed > received || confirmed - first > reportDelayMs) fail(503, 'unavailable')
}
