import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { validFeatureQuery } from './features.mjs'
import { fail, isDeviceId } from './validation.mjs'
import { projectVersionTarget } from './versions.mjs'

const permission = 'inventory:read'
const pageSize = 20
const cursorLifetime = 5 * 60_000
const versionStates = new Set(['below', 'met', 'unknown', 'unconfigured'])
const reportStatuses = new Set(['suspended', 'never', 'reported'])
const queryKeys = new Set(['device', 'cursor', 'versionState', 'feature', 'featureStatus', 'reportStatus'])
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex')

export function reconcileServiceInventory(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS service_inventory_audit (
      received_at TEXT NOT NULL,
      service_id TEXT,
      organization_id TEXT,
      site_id TEXT,
      group_id TEXT,
      action TEXT NOT NULL CHECK (action = 'inventory:read'),
      result TEXT NOT NULL CHECK (result IN ('ok', 'denied', 'invalid-query', 'cursor-expired')),
      returned_count INTEGER NOT NULL CHECK (returned_count BETWEEN 0 AND 20)
    ) STRICT
  `)
}

function parseQuery(params) {
  const seen = new Set()
  for (const [key, value] of params) {
    if (seen.has(key) || !queryKeys.has(key) || value === '') {
      fail(400, 'invalid-query')
    }
    seen.add(key)
  }
  const device = params.get('device')
  const versionState = params.get('versionState')
  const feature = params.get('feature')
  const featureStatus = params.get('featureStatus')
  const reportStatus = params.get('reportStatus')
  if (device !== null && !isDeviceId(device)) fail(400, 'invalid-query')
  if (versionState !== null && !versionStates.has(versionState)) fail(400, 'invalid-query')
  if (reportStatus !== null && !reportStatuses.has(reportStatus)) fail(400, 'invalid-query')
  if ((feature === null) !== (featureStatus === null) || !validFeatureQuery(feature, featureStatus)) {
    fail(400, 'invalid-query')
  }
  return { device, versionState, feature, featureStatus, reportStatus, cursor: params.get('cursor') }
}

function reportStatusOf(row) {
  if (row.reportSuspended) return 'suspended'
  return row.lastReportAt === null ? 'never' : 'reported'
}

function project(saved, targets) {
  const lastReportAt = saved.received_at
  const row = {
    id: saved.id,
    generation: saved.generation,
    os: lastReportAt === null ? 'unknown' : saved.os,
    version: lastReportAt === null ? null : saved.version,
    lastReportAt,
    reportSuspended: Boolean(saved.report_suspended),
  }
  const { target, state } = projectVersionTarget(row, targets)
  return { ...row, target, versionState: state }
}

export function createServiceInventory({ db, readers = [], organizationId, sites, targets, transact, rows, readStatuses }) {
  const configured = new Map(readers.map(reader => {
    const { id, organizationId, siteId, groupId, permission, expiresAt } = reader
    return [id, {
      identity: { id, organizationId, siteId, groupId, permission, expiresAt },
      featureFilter: Object.hasOwn(reader, 'featureFilter') && reader.featureFilter === true,
    }]
  }))
  const key = randomBytes(32)
  const sign = payload => createHmac('sha256', key).update(payload).digest()
  const insertAudit = db.prepare('INSERT INTO service_inventory_audit VALUES (?, ?, ?, ?, ?, ?, ?, ?)')

  function identify(principal) {
    const reader = configured.get(principal?.id)?.identity
    if (reader && reader.organizationId === organizationId && sites.has(reader.siteId) &&
        /^[0-9a-f]{64}$/.test(reader.groupId) && reader.permission === permission &&
        Object.entries(reader).every(([field, value]) => principal[field] === value)) {
      return reader
    }
    return null
  }

  function audit(now, reader, result, count = 0) {
    const { changes } = insertAudit.run(new Date(now).toISOString(), reader?.id ?? null, reader?.organizationId ?? null,
      reader?.siteId ?? null, reader?.groupId ?? null, permission, result, count)
    if (changes !== 1) throw new Error('service inventory audit insertion failed')
  }

  function readCursor(cursor, binding, now) {
    if (cursor.length > 512 || !/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{43}$/.test(cursor)) {
      fail(400, 'cursor-expired')
    }
    const [payload, signature] = cursor.split('.')
    const received = Buffer.from(signature, 'base64url')
    if (!timingSafeEqual(sign(payload), received) || received.toString('base64url') !== signature) {
      fail(400, 'cursor-expired')
    }
    const [savedBinding, issuedAt, offset] = JSON.parse(Buffer.from(payload, 'base64url'))
    if (savedBinding !== binding || issuedAt > now || now - issuedAt >= cursorLifetime) {
      fail(400, 'cursor-expired')
    }
    return { issuedAt, offset }
  }

  function read(reader, params, now) {
    const { device, versionState, feature, featureStatus, reportStatus, cursor } = parseQuery(params)
    const matching = rows(reader.siteId, device)
      .filter(saved => digest([reader.siteId, saved.group_label]) === reader.groupId)
    let projected = matching.map(saved => project(saved, targets))
    if (feature !== null) {
      const reported = readStatuses(matching.map(saved => saved.id), feature)
      projected = projected.map(row => {
        const status = reported.get(row.id) ?? 'unknown'
        if (!reported.has(row.id) || !validFeatureQuery(feature, status)) fail(503, 'unavailable')
        return { ...row, featureReport: { id: feature, status } }
      })
    }
    const snapshot = [reader, device, versionState, projected, matching.map(saved =>
      [saved.binding, saved.sequence, saved.report_control_revision])]
    if (feature !== null) snapshot.push(feature, featureStatus)
    if (reportStatus !== null) snapshot.push(reportStatus)
    const binding = digest(snapshot)
    const { issuedAt, offset } = cursor === null
      ? { issuedAt: now, offset: 0 }
      : readCursor(cursor, binding, now)
    const end = offset + pageSize
    const filtered = projected.filter(row => (versionState === null || row.versionState === versionState) &&
      (featureStatus === null || row.featureReport.status === featureStatus) &&
      (reportStatus === null || reportStatusOf(row) === reportStatus))
    const items = filtered.slice(offset, end)
    let nextCursor = null
    if (end < filtered.length) {
      const payload = Buffer.from(JSON.stringify([binding, issuedAt, end])).toString('base64url')
      nextCursor = `${payload}.${sign(payload).toString('base64url')}`
    }
    return { total: filtered.length, items, nextCursor }
  }

  return {
    serviceDenied(principal) {
      transact(() => audit(Date.now(), identify(principal), 'denied'))
    },
    serviceInventory(principal, params) {
      const outcome = transact(() => {
        const now = Date.now()
        const reader = identify(principal)
        const expires = Date.parse(reader?.expiresAt)
        if (!Number.isFinite(expires) || new Date(expires).toISOString() !== reader.expiresAt) {
          audit(now, reader, 'denied')
          return { error: 'denied' }
        }
        if (expires <= now) {
          audit(now, reader, 'denied')
          return { error: 'unauthenticated' }
        }
        if ((params.has('feature') || params.has('featureStatus')) &&
            !(configured.get(reader.id).featureFilter && Object.hasOwn(principal, 'featureFilter') &&
              principal.featureFilter === true)) {
          audit(now, reader, 'denied')
          return { error: 'denied' }
        }
        let result
        try {
          result = read(reader, params, now)
        } catch (error) {
          if (error.code !== 'invalid-query' && error.code !== 'cursor-expired') throw error
          audit(now, reader, error.code)
          return { error: error.code }
        }
        audit(now, reader, 'ok', result.items.length)
        return { result }
      })
      if (outcome.error === 'unauthenticated') fail(401, outcome.error)
      if (outcome.error) fail(outcome.error === 'denied' ? 403 : 400, outcome.error)
      return outcome.result
    },
  }
}
