import { createHash } from 'node:crypto'
import { reportState } from './bulk-preflight.mjs'
import { fail, isDeviceId, isSiteId } from './validation.mjs'

const windowMs = 86_400_000
const itemLimit = 20
const impactKeys = {
  normal: 'normal',
  delayed: 'delayed',
  'long-unreported': 'longUnreported',
  'never-reported': 'never',
}

function parseQuery(params) {
  if (!(params instanceof URLSearchParams)) fail(400, 'invalid-query')
  const siteId = params.get('site')
  const groupId = params.get('group')
  const phase = params.get('phase')
  const device = params.get('device')
  const collection = params.get('collection')
  const impact = params.get('impact')
  const count = [siteId, groupId, phase, device, collection, impact].filter(value => value !== null).length
  if (params.size !== count || !isSiteId(siteId) ||
      (groupId !== null && !/^[0-9a-f]{64}$/.test(groupId)) ||
      (phase !== null && phase !== 'observing' && phase !== 'confirmed') ||
      (device !== null && !isDeviceId(device)) ||
      (collection !== null && collection !== '1') ||
      (impact !== null && (impact !== '1' || collection !== '1' || device !== null))) fail(400, 'invalid-query')
  return { siteId, groupId, phase, device, includeCollection: collection === '1', includeImpact: impact === '1' }
}

function impactKey(saved, asOf, state) {
  if (saved.report_suspended) return 'suspended'
  if (saved.received_at !== null && saved.received_at > asOf) return 'pending'
  return impactKeys[state]
}

function compareItems(left, right) {
  if (left.recovery.phase !== right.recovery.phase) return left.recovery.phase === 'observing' ? -1 : 1
  if (left.recovery.firstAt !== right.recovery.firstAt) {
    return left.recovery.firstAt > right.recovery.firstAt ? -1 : 1
  }
  if (left.id === right.id) return 0
  return left.id < right.id ? -1 : 1
}

export function readGroupRecoveries(access, params, readScopedDevices, outages, reportRecovery) {
  if (!access.admin) fail(403, 'forbidden')
  const { siteId, groupId, phase, device, includeCollection, includeImpact } = parseQuery(params)
  if (!access.allowed.has(siteId)) fail(404, 'not-found')

  const asOf = new Date().toISOString()
  const from = new Date(Date.parse(asOf) - windowMs).toISOString()
  let current = readScopedDevices(new Set([siteId]))
  if (groupId !== null) {
    current = current.filter(({ group_label }) => group_label !== null &&
      createHash('sha256').update(JSON.stringify([siteId, group_label])).digest('hex') === groupId)
    if (current.length === 0) fail(404, 'not-found')
  }

  const counts = { observing: 0, confirmed: 0 }
  const page = { scopeRevision: access.revision, asOf, from, siteId, groupId, phase, device, counts }
  const outage = outages.get(siteId)
  if (outage) {
    return {
      ...page,
      items: [],
      ...(includeCollection && { collectionOutage: { lastConfirmedAt: outage.lastConfirmedAt } }),
      ...(includeImpact && { impact: null }),
    }
  }

  const matches = []
  const impact = includeImpact
    ? { total: current.length, normal: 0, delayed: 0, longUnreported: 0, never: 0, suspended: 0, pending: 0 }
    : null
  for (const saved of current) {
    if (device !== null && saved.id !== device) continue
    const state = reportState(saved, asOf)
    if (impact) {
      const key = impactKey(saved, asOf, state)
      impact[key]++
      if (key !== 'normal') continue
    } else if (state !== 'normal') continue
    const recovery = reportRecovery.read(saved, asOf)
    if (!recovery || recovery.firstAt <= from || recovery.firstAt > asOf) continue
    counts[recovery.phase]++
    if (phase === null || recovery.phase === phase) {
      matches.push({ id: saved.id, generation: saved.generation, lastReportAt: saved.received_at, recovery })
    }
  }
  const items = matches.sort(compareItems).slice(0, itemLimit)
  return {
    ...page,
    items,
    ...(includeCollection && { collectionOutage: null }),
    ...(includeImpact && { impact }),
  }
}
