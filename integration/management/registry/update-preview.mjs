import { isDeepStrictEqual } from 'node:util'

const stageSizes = [5, 20, 40, 47]
const statuses = ['success', 'failure', 'unknown', 'held', 'canceled']

export const updateCampaignId = 'prd-517-synthetic'

export function syntheticUpdateRoster() {
  const stages = stageSizes.flatMap((size, index) => Array(size).fill(index + 1))
  return Array.from({ length: 120 }, (_, index) => ({
    id: `prd-517-device-${String(index + 1).padStart(3, '0')}`,
    generation: 1,
    stage: stages[index] ?? null,
    target: 'synthetic-linux-x64',
    signature: 'synthetic-signature-reference',
    profile: 'synthetic-update-profile',
    version: 'synthetic-version-2',
  }))
}

export function updateTarget(device) {
  const { id, generation, target, signature, profile, version } = device
  return { id, generation, target, signature, profile, version }
}

export function updateTime(value) {
  return Number.isSafeInteger(value) && value >= 0
}

export function updateRowsById(rows, devices, exact = false) {
  if (!Array.isArray(rows)) return null
  const ids = new Set(devices.map(device => device.id))
  const indexed = new Map()
  for (const row of rows) {
    if (!ids.has(row?.id) || indexed.has(row.id)) return null
    indexed.set(row.id, row)
  }
  if (exact && indexed.size !== ids.size) return null
  return indexed
}

export function summarizeUpdate(roster, reports, { from, cutoffAt, attemptId }) {
  const indexed = updateRowsById(reports, roster)
  const counts = { success: 0, failure: 0, unknown: 0, held: 0, canceled: 0 }
  const invalid = !indexed || !updateTime(from) || !updateTime(cutoffAt) || cutoffAt < from
  let evidenceValid = !invalid
  const outcomes = roster.map(device => {
    const report = indexed?.get(device.id)
    let status = 'unknown'
    if (!invalid && report) {
      const { startedAt, observedAt } = report
      const timed = updateTime(observedAt) && observedAt >= from && observedAt <= cutoffAt
      const started = updateTime(startedAt) && startedAt >= from && startedAt <= observedAt
      const needsStart = report.status === 'success' || report.status === 'failure'
      if ((attemptId === undefined || report.attemptId === attemptId) &&
          isDeepStrictEqual(report.binding, updateTarget(device)) && statuses.includes(report.status) &&
          timed && (needsStart ? started : startedAt == null || started)) {
        status = report.status
      } else {
        evidenceValid = false
      }
    }
    counts[status]++
    return { id: device.id, status, startedAt: updateTime(report?.startedAt) ? report.startedAt : null,
      observedAt: updateTime(report?.observedAt) ? report.observedAt : null }
  })
  return { counts, outcomes, evidenceValid }
}
