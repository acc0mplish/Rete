import { fail, isSiteId } from './validation.mjs'
import { versionStates } from './versions.mjs'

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

export function readGroupHealth({ admin, allowed, revision }, params, rows, outages) {
  if (!admin) fail(403, 'forbidden')
  if (!(params instanceof URLSearchParams)) fail(400, 'invalid-query')
  const siteId = params.get('site')
  const groupId = params.get('group')
  if (!isSiteId(siteId) || (groupId !== null && !/^[0-9a-f]{64}$/.test(groupId)) ||
      params.size !== (groupId === null ? 1 : 2)) fail(400, 'invalid-query')
  if (!allowed.has(siteId)) fail(404, 'not-found')

  const asOf = new Date().toISOString()
  const reports = { suspended: 0, outage: 0, pending: 0, never: 0, delayed: 0, longUnreported: 0, normal: 0 }
  const versions = Object.fromEntries(versionStates.map(state => [state, 0]))
  let total = 0
  let unassigned = 0
  for (const row of rows(new Set([siteId]), asOf, false)) {
    if (row.site.id !== siteId || (groupId !== null && row.group?.id !== groupId)) continue
    total++
    if (!row.group) unassigned++
    const key = reportKey(row, asOf, outages)
    reports[key]++
    if (key === 'normal') versions[row.versionTarget?.state ?? 'unconfigured']++
  }
  if (groupId !== null && total === 0) fail(404, 'not-found')
  return { scopeRevision: revision, asOf, siteId, groupId, total, unassigned, reports, versions }
}
