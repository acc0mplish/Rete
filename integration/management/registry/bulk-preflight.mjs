import { reportDelayMs } from './report-recovery.mjs'
import { fail, isDeviceId } from './validation.mjs'

export function reportState(saved, asOf, outage) {
  const cutoff = outage ? outage.lastConfirmedAt : asOf
  if (outage && (cutoff === null || saved.received_at === null || saved.received_at > cutoff)) {
    return 'pending'
  }
  if (saved.received_at === null) return 'never-reported'
  const age = Date.parse(cutoff) - Date.parse(saved.received_at)
  if (age <= reportDelayMs) return 'normal'
  if (age <= 900_000) return 'delayed'
  return 'long-unreported'
}

function hasKeys(value, keys) {
  return value !== null && typeof value === 'object' &&
    [Object.prototype, null].includes(Object.getPrototypeOf(value)) &&
    Reflect.ownKeys(value).length === keys.length &&
    keys.every(key => Object.hasOwn(value, key))
}

function targetIds(body) {
  if (!hasKeys(body, ['targets']) || !Array.isArray(body.targets) ||
      body.targets.length < 1 || body.targets.length > 100) fail(400, 'invalid-preflight-preview')

  const ids = new Set()
  for (const target of body.targets) {
    if (!hasKeys(target, ['id', 'editVersion']) || !isDeviceId(target.id) ||
        typeof target.editVersion !== 'string' || !/^[0-9a-f]{64}$/.test(target.editVersion) ||
        ids.has(target.id)) fail(400, 'invalid-preflight-preview')
    ids.add(target.id)
  }
  return [...ids]
}

export function projectPreflight(saved, asOf, outages) {
  const os = saved.received_at === null ? 'unknown' : saved.os ?? 'unknown'
  const row = { id: saved.id, generation: saved.generation, os }
  if (saved.report_suspended) return { ...row, status: 'suspended', preflight: null }
  if (saved.outage_active !== 0 || outages.has(saved.site)) {
    return { ...row, status: 'outage', preflight: null }
  }
  if (saved.received_at === null) return { ...row, status: 'never', preflight: null }
  if (saved.received_at > asOf || reportState(saved, asOf) !== 'normal') {
    return { ...row, status: 'stale', preflight: null }
  }
  if (saved.preflight === null) return { ...row, status: 'missing', preflight: null }

  const preflight = { ...JSON.parse(saved.preflight), receivedAt: saved.received_at }
  return { ...row, status: preflight.space, preflight }
}

export function preflightRows(bound) {
  return `
    SELECT current.*, p.preflight, o.active AS outage_active FROM (${bound}) AS current
    LEFT JOIN site_review_outage AS o ON o.site = current.site
    LEFT JOIN report_preflight AS p ON p.binding = current.binding AND p.sequence = current.sequence
  `
}

export function createBulkPreflight(db, bound, scope, inScope, assignments, outages, transact) {
  const findTargets = db.prepare(`
    ${preflightRows(bound)}
    WHERE current.id IN (SELECT value FROM json_each(?))
  `)

  return (member, body) => transact(() => {
    const { admin, allowed, revision } = scope(member)
    if (!admin) fail(403, 'forbidden')
    const ids = targetIds(body)
    const scoped = findTargets.all(JSON.stringify(ids)).filter(saved => inScope(saved, allowed))
    if (scoped.length !== ids.length) fail(404, 'not-found')
    const metadata = assignments.projectScoped(ids, true)
    if (body.targets.some(({ id, editVersion }) => metadata.get(id).editVersion !== editVersion)) {
      fail(409, 'stale-preflight-preview')
    }

    const asOf = new Date().toISOString()
    const current = new Map(scoped.map(saved => [saved.id, saved]))
    return { scopeRevision: revision, asOf, items: ids.map(id => projectPreflight(current.get(id), asOf, outages)) }
  })
}
