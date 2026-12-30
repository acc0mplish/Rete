import { fail } from './validation.mjs'

export const freshReportMs = 180_000
export const requiredHealthyReports = 2

const devicePattern = /^[A-Za-z0-9_-]{1,64}$/
const invalid = () => fail(400, 'invalid-incident')
const object = value => {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) invalid()
  return value
}
const label = value => {
  if (typeof value !== 'string' || !value || value.length > 128 || value.includes('\0')) invalid()
  return value
}
const deviceId = value => {
  if (typeof value !== 'string' || !devicePattern.test(value)) invalid()
  return value
}
const positive = value => {
  if (!Number.isSafeInteger(value) || value < 1) invalid()
  return value
}
const timeOf = value => {
  const time = typeof value === 'string' && value.length === 24 ? Date.parse(value) : NaN
  if (!Number.isFinite(time) || new Date(time).toISOString() !== value) invalid()
  return time
}
const key = (organization, site) => `${organization}\0${site}`

export function createIncidentTracker() {
  const scopes = new Map()
  const getScope = (organization, site) => {
    const scope = scopes.get(key(label(organization), label(site)))
    if (!scope) invalid()
    return scope
  }
  const getRecord = input => {
    const scope = getScope(input.organization, input.site)
    const record = scope.devices.get(deviceId(input.deviceId))
    if (!record) invalid()
    return { scope, record }
  }
  function restart(record, faultAt) {
    record.faultAt = faultAt
    record.streak = 0
    record.resolved = false
    record.cause = null
    record.manual = null
  }
  function expire(record, now) {
    if (!record.latest) return
    const staleAt = timeOf(record.latest.at) + freshReportMs + 1
    if (now >= staleAt && (record.faultAt === null || record.faultAt < staleAt)) restart(record, staleAt)
  }
  function project(record, scope, now) {
    expire(record, now)
    const state = scope.collection.status === 'outage' ? 'collection-outage' :
      !record.latest ? 'no-report' :
      now - timeOf(record.latest.at) > freshReportMs ? 'stale-report' :
      record.resolved ? 'resolved' :
      record.faultAt === null ? 'healthy' :
      !record.cause?.recovered || record.cause.source !== 'indicator' ? 'cause-open' : 'confirming'
    const nextAction = state === 'collection-outage' ? 'restore-collection' :
      ['no-report', 'stale-report'].includes(state) ? 'collect-fresh-report' :
      state === 'cause-open' ? 'verify-cause-recovery' :
      state === 'confirming' ? 'confirm-healthy-reports' : 'none'
    const { latest, cause, manual } = record
    return {
      organization: record.organization, site: record.site, deviceId: record.deviceId,
      state, resolved: record.resolved, collection: scope.collection.status,
      cause: cause ? { ...cause } : null,
      latest: latest ? {
        generation: latest.generation, sequence: latest.sequence, healthy: latest.healthy, at: latest.at,
      } : null,
      healthyStreak: record.streak, requiredHealthyReports,
      manualConfirmation: manual ? { ...manual } : null, nextAction,
    }
  }
  function configureScope(input) {
    object(input)
    const organization = label(input.organization), site = label(input.site)
    if (!Array.isArray(input.deviceIds)) invalid()
    const ids = new Set()
    for (const value of input.deviceIds) {
      const id = deviceId(value)
      if (ids.has(id)) invalid()
      ids.add(id)
    }
    let scope = scopes.get(key(organization, site))
    if (!scope) {
      scope = { organization, site, collection: { status: 'available', at: null }, floor: null,
        devices: new Map(), highWater: new Map() }
      scopes.set(key(organization, site), scope)
    }
    for (const id of scope.devices.keys()) if (!ids.has(id)) scope.devices.delete(id)
    for (const id of ids) if (!scope.devices.has(id)) {
      scope.devices.set(id, {
        organization, site, deviceId: id, generation: 0, latest: null, streak: 0,
        faultAt: scope.floor, resolved: false, cause: null, manual: null,
      })
    }
  }
  function setCollection(input) {
    object(input)
    const scope = getScope(input.organization, input.site)
    if (!['available', 'outage'].includes(input.status)) invalid()
    const at = timeOf(input.at)
    const previous = scope.collection
    if (previous.at !== null && at <= timeOf(previous.at)) {
      if (input.at === previous.at && input.status === previous.status) return { ...previous }
      invalid()
    }
    scope.collection = { status: input.status, at: input.at }
    if (previous.status !== input.status) {
      scope.floor = at
      for (const record of scope.devices.values()) {
        restart(record, Math.max(record.faultAt ?? at, at))
      }
    }
    return { ...scope.collection }
  }
  function recordReport(input, now) {
    object(input)
    const id = deviceId(input.deviceId)
    const generation = positive(input.generation), sequence = positive(input.sequence)
    if (typeof input.healthy !== 'boolean') invalid()
    const at = timeOf(input.at), current = now === undefined ? at : timeOf(now)
    if (at > current) invalid()
    const scope = getScope(input.organization, input.site), record = scope.devices.get(id)
    if (!record) return { accepted: false, reason: 'out-of-scope' }
    const previousReport = scope.highWater.get(id)
    if (previousReport && generation < previousReport.generation) return { accepted: false, reason: 'old-generation' }
    const turnover = !!previousReport && generation > previousReport.generation
    if (previousReport && !turnover) {
      if (sequence === previousReport.sequence) return { accepted: false, reason: 'duplicate' }
      if (sequence < previousReport.sequence) return { accepted: false, reason: 'out-of-order' }
    }
    if (current - at > freshReportMs) return { accepted: false, reason: 'stale-report' }
    if (previousReport && at <= previousReport.at) return { accepted: false, reason: 'stale-report' }
    if (scope.floor !== null && at < scope.floor) return { accepted: false, reason: 'stale-report' }
    if (turnover) {
      restart(record, scope.floor)
    } else expire(record, current)
    if (record.faultAt !== null && at < record.faultAt) return { accepted: false, reason: 'stale-report' }
    const lastCauseAt = turnover ? null : previousReport?.lastCauseAt ?? null
    scope.highWater.set(id, { generation, sequence, at, lastCauseAt })
    record.generation = generation
    const previous = turnover ? null : record.latest
    record.latest = { generation, sequence, healthy: input.healthy, at: input.at }
    if (!input.healthy) {
      restart(record, at)
      return { accepted: true, turnover }
    }
    let streak = 0
    if (scope.collection.status === 'available' && record.cause?.recovered) {
      const gap = previous ? at - timeOf(previous.at) : NaN
      const consecutive = previous?.healthy && sequence === previous.sequence + 1 &&
        gap >= 0 && gap <= freshReportMs
      if (at >= timeOf(record.cause.at)) streak = consecutive ? record.streak + 1 : 1
    }
    record.streak = streak
    record.resolved = streak >= requiredHealthyReports
    return { accepted: true, turnover }
  }
  function recordCause(input) {
    object(input)
    const { scope, record } = getRecord(input)
    if (typeof input.recovered !== 'boolean' || (input.source ?? 'indicator') !== 'indicator') invalid()
    const at = timeOf(input.at)
    const generation = positive(input.generation)
    if (generation !== record.generation || scope.collection.status !== 'available') invalid()
    expire(record, at)
    if (record.faultAt === null || at < record.faultAt) invalid()
    const watermark = scope.highWater.get(record.deviceId)
    if (watermark.lastCauseAt !== null && at <= watermark.lastCauseAt) {
      if (at === watermark.lastCauseAt && input.recovered === record.cause?.recovered) return { ...record.cause }
      invalid()
    }
    if (!input.recovered) restart(record, at)
    watermark.lastCauseAt = at
    if (input.recovered && record.cause?.recovered) return { ...record.cause }
    record.cause = { generation, recovered: input.recovered, source: 'indicator', at: input.at }
    return { ...record.cause }
  }
  function confirmManually(input) {
    object(input)
    const { record } = getRecord(input)
    const by = label(input.by), at = input.at
    timeOf(at)
    record.manual = { source: 'manual', by, at }
    return { ...record.manual }
  }
  const snapshot = input => {
    object(input)
    const scope = getScope(input.organization, input.site), now = timeOf(input.at)
    return [...scope.devices.values()].map(record => project(record, scope, now))
  }
  const read = input => {
    object(input)
    const { scope, record } = getRecord(input)
    return project(record, scope, timeOf(input.at))
  }
  return { configureScope, setCollection, recordReport, recordCause, confirmManually, snapshot, read }
}
