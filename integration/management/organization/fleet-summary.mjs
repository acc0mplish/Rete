export const reportStatusBuckets = Object.freeze([
  'normal',
  'delayed',
  'long-unreported',
  'never-reported',
  'suspended',
  'unavailable',
  'unknown',
])

export function summarizeReportedPage(rows) {
  if (!Array.isArray(rows)) throw new TypeError('reported rows must be an array')
  const counts = {
    normal: 0,
    delayed: 0,
    'long-unreported': 0,
    'never-reported': 0,
    suspended: 0,
    unavailable: 0,
    unknown: 0,
  }
  for (const row of rows) {
    const state = row?.report?.state
    const bucket = typeof state === 'string' && state !== 'unknown' && Object.hasOwn(counts, state)
      ? state
      : 'unknown'
    counts[bucket] += 1
  }
  return Object.freeze({
    scope: 'page',
    rowCount: rows.length,
    counts: Object.freeze(counts),
  })
}

export const summarizeReported = summarizeReportedPage
export const summarizeReportStatus = summarizeReportedPage
export const summarizeFleetSummary = summarizeReportedPage
