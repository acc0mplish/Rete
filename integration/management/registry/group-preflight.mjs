import { createHash } from 'node:crypto'
import { preflightRows, projectPreflight } from './bulk-preflight.mjs'
import { fail, isDeviceId, isSiteId } from './validation.mjs'

const emptyCounts = { space: 0, windows: 0, macos: 0, linux: 0, unknown: 0, evidence: 0, clear: 0 }
const reportedOs = new Set(['windows', 'macos', 'linux', 'unknown'])
const evidenceGaps = new Set(['suspended', 'outage', 'never', 'stale', 'missing'])
const itemLimit = 20

function parseQuery(params) {
  if (!(params instanceof URLSearchParams)) fail(400, 'invalid-query')
  const siteId = params.get('site')
  const groupId = params.get('group')
  const reason = params.get('reason')
  const device = params.get('device')
  const osValues = params.getAll('os')
  const gapValues = params.getAll('gap')
  const count = [siteId, groupId, reason, device].filter(value => value !== null).length +
    osValues.length + gapValues.length
  if (params.size !== count || !isSiteId(siteId) ||
      (groupId !== null && !/^[0-9a-f]{64}$/.test(groupId)) ||
      (reason !== null && !Object.hasOwn(emptyCounts, reason)) ||
      (device !== null && !isDeviceId(device))) fail(400, 'invalid-query')
  return { siteId, groupId, reason, device, osValues, gapValues }
}

// Keep these predicates in sync with client/src/components/management/preflightTriage.ts.
function checkReasons(preflight) {
  if (preflight === null) return ['evidence']
  const reasons = []
  if (preflight.space === 'insufficient') reasons.push('space')

  let platformUnknown = false
  if ('install' in preflight) {
    const { install, service, tray, session } = preflight
    if (service === 'stopped' || service === 'missing' || tray === 'stopped' || session === 'signed-out') {
      reasons.push('windows')
    }
    platformUnknown = [install, service, tray, session].includes('unknown')
  } else if ('screen' in preflight) {
    const permissions = [preflight.screen, preflight.input]
    if (permissions.includes('denied') || permissions.includes('restart-required')) reasons.push('macos')
    platformUnknown = permissions.includes('unknown')
  } else if ('capture' in preflight) {
    const permissions = [preflight.capture, preflight.input]
    if (preflight.session === 'headless' || permissions.includes('blocked') || permissions.includes('approval-required')) {
      reasons.push('linux')
    }
    platformUnknown = preflight.session === 'unknown' || permissions.includes('unknown')
  }
  if (preflight.space === 'unknown' || platformUnknown) reasons.push('unknown')
  return reasons.length === 0 ? ['clear'] : reasons
}

export function createGroupPreflight(db, bound, scope, inScope, outages, transact) {
  const readSite = db.prepare(`${preflightRows(bound)} WHERE current.site = ?`)

  return (member, params) => transact(() => {
    const { admin, allowed, revision } = scope(member)
    if (!admin) fail(403, 'forbidden')
    const { siteId, groupId, reason, device, osValues, gapValues } = parseQuery(params)
    if (!allowed.has(siteId)) fail(404, 'not-found')

    const asOf = new Date().toISOString()
    let current = readSite.all(siteId).filter(saved => inScope(saved, allowed))
    if (groupId !== null) {
      current = current.filter(({ group_label }) => group_label !== null &&
        createHash('sha256').update(JSON.stringify([siteId, group_label])).digest('hex') === groupId)
      if (current.length === 0) fail(404, 'not-found')
    }
    const [os] = osValues
    if (osValues.length > 1 || (os !== undefined && !reportedOs.has(os))) fail(400, 'invalid-query')
    const [gap] = gapValues
    if (gapValues.length > 1 || (gap !== undefined && !evidenceGaps.has(gap))) fail(400, 'invalid-query')

    const counts = { ...emptyCounts }
    let total = 0
    const matches = []
    for (const saved of current) {
      if (device !== null && saved.id !== device) continue
      const item = projectPreflight(saved, asOf, outages)
      if (os !== undefined && item.os !== os) continue
      if (gap !== undefined && item.status !== gap) continue
      total++
      const reasons = checkReasons(item.preflight)
      for (const key of reasons) counts[key]++
      if (reason === null || reasons.includes(reason)) matches.push(item)
    }
    const items = matches.sort((left, right) => left.id < right.id ? -1 : Number(left.id > right.id))
      .slice(0, itemLimit)
    return {
      scopeRevision: revision, asOf, siteId, groupId, reason, device,
      ...(os === undefined ? {} : { os }), ...(gap === undefined ? {} : { gap }), total, counts, items,
    }
  })
}
