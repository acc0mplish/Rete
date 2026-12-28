import { featureStatuses, validFeatureQuery } from './features.mjs'
import { fail, isSiteId } from './validation.mjs'
import { versionStates } from './versions.mjs'

const featureIds = ['terminal', 'clipboard.text-image', 'core.host']
const reportKeys = {
  'never-reported': 'never',
  delayed: 'delayed',
  'long-unreported': 'longUnreported',
  normal: 'normal',
  pending: 'pending',
}

function reportKey(row, asOf, outages) {
  if (row.reportSuspended === true) return 'suspended'
  if (outages.has(row.site.id)) return 'outage'
  if (row.lastReportAt !== null && row.lastReportAt > asOf) return 'pending'
  return reportKeys[row.reportState]
}

function healthCounts() {
  return {
    reports: { suspended: 0, outage: 0, pending: 0, never: 0, delayed: 0, longUnreported: 0, normal: 0 },
    versions: Object.fromEntries(versionStates.map(state => [state, 0])),
  }
}

export function readGroupHealth({ admin, allowed, revision }, params, rows, outages, readFeatureStatuses) {
  if (!admin) fail(403, 'forbidden')
  if (!(params instanceof URLSearchParams)) fail(400, 'invalid-query')
  const siteId = params.get('site')
  const groupId = params.get('group')
  const breakdownParam = params.get('breakdown')
  const includeBreakdown = breakdownParam !== null
  if (!isSiteId(siteId) || (groupId !== null && !/^[0-9a-f]{64}$/.test(groupId)) ||
      (includeBreakdown && (breakdownParam !== '1' || groupId !== null)) ||
      params.size !== (groupId !== null || includeBreakdown ? 2 : 1)) fail(400, 'invalid-query')
  if (!allowed.has(siteId)) fail(404, 'not-found')

  const asOf = new Date().toISOString()
  const { reports, versions } = healthCounts()
  const reportStates = Object.fromEntries(Object.keys(reportKeys).map(state => [state, 0]))
  const groups = includeBreakdown ? new Map() : null
  const ids = []
  let unassigned = 0
  for (const row of rows(new Set([siteId]), asOf, false)) {
    if (row.site.id !== siteId || (groupId !== null && row.group?.id !== groupId)) continue
    ids.push(row.id)
    reportStates[row.reportState]++
    if (!row.group) unassigned++
    const key = reportKey(row, asOf, outages)
    reports[key]++
    const version = key === 'normal' ? row.versionTarget?.state ?? 'unconfigured' : null
    if (version !== null) versions[version]++
    if (groups) {
      const id = row.group?.id ?? null
      let counts = groups.get(id)
      if (!counts) {
        counts = { groupId: id, total: 0, ...healthCounts() }
        groups.set(id, counts)
      }
      counts.total++
      counts.reports[key]++
      if (version !== null) counts.versions[version]++
    }
  }
  const total = ids.length
  if (groupId !== null && total === 0) fail(404, 'not-found')
  const featureCounts = {}
  for (const feature of featureIds) {
    const counts = Object.fromEntries(featureStatuses.map(status => [status, 0]))
    const reported = readFeatureStatuses(ids, feature)
    for (const id of ids) {
      if (!reported.has(id)) fail(503, 'unavailable')
      const status = reported.get(id) ?? 'unknown'
      if (!validFeatureQuery(feature, status)) fail(503, 'unavailable')
      counts[status]++
    }
    featureCounts[feature] = counts
  }
  const result = { scopeRevision: revision, asOf, siteId, groupId, total, unassigned, reports, versions, featureCounts, reportStates }
  if (groups) {
    const unassignedGroup = groups.get(null)
    groups.delete(null)
    result.breakdown = [...groups.keys()].sort().map(id => groups.get(id))
    if (unassignedGroup) result.breakdown.push(unassignedGroup)
  }
  return result
}
