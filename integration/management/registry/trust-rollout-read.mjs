import { isOperationId } from './receipts.mjs'
import { classifications, guarded, timestamp, unavailable } from './trust-rollout-store.mjs'
import { fail, isDeviceId } from './validation.mjs'

const pageSize = 20
const emptyCounts = { target: 0, previous: 0, unexpected: 0, unreported: 0, stale: 0, suspended: 0, outage: 0 }
const invalidQuery = () => fail(400, 'invalid-query')

function parseQuery(params) {
  if (!(params instanceof URLSearchParams)) invalidQuery()
  const device = params.get('device')
  if (device !== null) {
    if (params.size !== 1 || !isDeviceId(device)) invalidQuery()
    return { device, offset: 0, status: null }
  }
  const rawOffset = params.get('offset')
  const status = params.get('status')
  const recognizedCount = Number(rawOffset !== null) + Number(status !== null)
  if (params.size !== recognizedCount || (status !== null && !Object.hasOwn(emptyCounts, status))) invalidQuery()
  const raw = rawOffset ?? '0'
  const offset = Number(raw)
  if (!Number.isSafeInteger(offset) || offset < 0 || offset % pageSize !== 0 ||
      String(offset) !== raw) invalidQuery()
  return { device, offset, status }
}

function projectStatus(saved, evidence, revision, now, receivedTime, outage) {
  if (evidence) {
    if (evidence.id !== saved.id || evidence.generation !== saved.generation || evidence.site !== saved.site ||
        evidence.revision !== revision || !Number.isSafeInteger(evidence.sequence) ||
        evidence.sequence < 1 || evidence.sequence !== saved.sequence ||
        receivedTime === null || evidence.received_at !== saved.received_at ||
        !classifications.includes(evidence.status)) unavailable()
  }
  if (saved.report_suspended === 1) return 'suspended'
  if (outage) return 'outage'
  if (!evidence) return 'unreported'
  return now - receivedTime > 180_000 ? 'stale' : evidence.status
}

function projectRows(access, options, revision, now, counts) {
  const { readScopedDevices, checkActiveBinding, outages, findOutage, store } = options
  const siteOutages = new Map()
  const ids = new Set()
  const bindings = new Set()
  const rows = []
  for (const saved of readScopedDevices(access.allowed)) {
    const { id, site, generation, binding, report_suspended: suspended, report_control_revision: control } = saved
    if (!access.allowed.has(site) || !isDeviceId(id) || ids.has(id) ||
        !isOperationId(binding) || bindings.has(binding) ||
        !Number.isSafeInteger(generation) || generation < 1 ||
        (control === null ? suspended !== null :
          !Number.isSafeInteger(control) || control < 1 || ![0, 1].includes(suspended))) unavailable()
    ids.add(id)
    bindings.add(binding)
    checkActiveBinding(saved)
    if (!siteOutages.has(site)) {
      const active = findOutage.get(site)?.active
      if (active !== 0 && active !== 1) unavailable()
      siteOutages.set(site, active === 1 || outages.has(site))
    }
    const receivedTime = saved.received_at === null ? null : timestamp(saved.received_at)
    if (receivedTime !== null && receivedTime > now) unavailable()
    const evidence = store.find(binding)
    const status = projectStatus(saved, evidence, revision, now, receivedTime, siteOutages.get(site))
    counts[status]++
    const receivedAt = status === 'stale' || classifications.includes(status) ? evidence.received_at : null
    rows.push({ id, site, generation, status, receivedAt })
  }
  return rows.sort((left, right) => left.id < right.id ? -1 : 1)
}

export function createTrustRolloutReader(options) {
  const { scope, transact, store, revision, audit } = options
  return (member, params) => guarded(() => transact(() => {
    store.checkCurrent()
    const access = scope(member)
    if (!access.admin) fail(403, 'forbidden')
    const { device, offset, status } = parseQuery(params)
    options.checkRoster()
    const now = Date.now()
    const asOf = new Date(now).toISOString()
    const counts = { ...emptyCounts }
    const rows = revision === null ? [] : projectRows(access, options, revision, now, counts)
    const total = rows.length
    let matchingRows = rows
    if (device !== null) matchingRows = rows.filter(row => row.id === device)
    else if (status !== null) matchingRows = rows.filter(row => row.status === status)
    if (offset >= Math.max(matchingRows.length, 1)) invalidQuery()
    const items = matchingRows.slice(offset, offset + pageSize)
    audit(access.configured, asOf, revision, offset, items.length)
    store.checkCurrent()
    const result = { scopeRevision: access.revision, asOf, revision, counts, total, offset, items }
    if (device !== null) return { ...result, device, matched: items.length }
    return status === null ? result : { ...result, status, matched: counts[status] }
  }))
}
