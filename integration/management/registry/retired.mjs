import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { fail } from './validation.mjs'

const pageSize = 20
const cursorLifetime = 5 * 60_000
const queryKeys = new Set([
  'q', 'site', 'cursor', 'retiredFrom', 'retiredTo', 'generation', 'recovery', 'recoveryState',
  'recoverySites',
])
const recoveryStates = new Set(['pending', 'confirmed', 'unknown'])
const dayMilliseconds = 24 * 60 * 60_000

function koreanMidnight(date) {
  if (date === null) return null
  if (date.length !== 10 || !/^\d{4}-\d{2}-\d{2}$/.test(date) || date.startsWith('0000')) {
    fail(400, 'invalid-query')
  }
  const utcMidnight = Date.parse(`${date}T00:00:00Z`)
  if (!Number.isFinite(utcMidnight) || new Date(utcMidnight).toISOString().slice(0, 10) !== date) {
    fail(400, 'invalid-query')
  }
  return utcMidnight - 9 * 60 * 60_000
}

export function parseRetiredQuery(params) {
  const seen = new Set()
  for (const [key, value] of params) {
    if (!queryKeys.has(key) || seen.has(key) || value === '') fail(400, 'invalid-query')
    seen.add(key)
  }
  const q = params.get('q') ?? ''
  if (q.length > 64 || /[^A-Za-z0-9_-]/.test(q)) fail(400, 'invalid-query')
  const from = koreanMidnight(params.get('retiredFrom'))
  const to = koreanMidnight(params.get('retiredTo'))
  if (from !== null && to !== null && from > to) fail(400, 'invalid-query')
  const rawGeneration = params.get('generation')
  const generation = rawGeneration === null ? null : Number(rawGeneration)
  if (rawGeneration !== null
    && (!/^[1-9]/.test(rawGeneration) || /[^0-9]/.test(rawGeneration) || !Number.isSafeInteger(generation))) {
    fail(400, 'invalid-query')
  }
  const recovery = params.get('recovery')
  if (recovery !== null && recovery !== '1') fail(400, 'invalid-query')
  const recoverySites = params.get('recoverySites')
  if (recoverySites !== null && (recovery !== '1' || recoverySites !== '1')) fail(400, 'invalid-query')
  const recoveryState = params.get('recoveryState')
  if (recoveryState !== null && (recovery !== '1' || !recoveryStates.has(recoveryState))) {
    fail(400, 'invalid-query')
  }
  return {
    q: q.toLowerCase(), site: params.get('site'), cursor: params.get('cursor'), from, to, generation,
    recovery: recovery === '1', recoveryState, recoverySites: recoverySites === '1',
  }
}

function digest(value) {
  return createHash('sha256').update(JSON.stringify(value)).digest('base64url')
}

export function reconcileRetiredRecoveryAudit(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS retired_recovery_audit (
      actor_hash TEXT NOT NULL,
      recorded_at TEXT NOT NULL,
      returned_count INTEGER NOT NULL CHECK (returned_count >= 0)
    ) STRICT;
  `)
}

export function createRetiredRecoveryAudit(db) {
  const insert = db.prepare(`
    INSERT INTO retired_recovery_audit (actor_hash, recorded_at, returned_count) VALUES (?, ?, ?)
  `)
  const read = db.prepare(`
    SELECT actor_hash, recorded_at, returned_count FROM retired_recovery_audit WHERE rowid = ?
  `)
  const totalChanges = db.prepare('SELECT total_changes() AS count')

  return (actor, returnedCount) => {
    const recordedAt = new Date().toISOString()
    const before = totalChanges.get().count
    const inserted = insert.run(actor, recordedAt, returnedCount)
    if (inserted.changes !== 1 || totalChanges.get().count - before !== 1) fail(503, 'unavailable')

    const saved = read.get(inserted.lastInsertRowid)
    if (!saved || saved.actor_hash !== actor || saved.recorded_at !== recordedAt ||
        saved.returned_count !== returnedCount) fail(503, 'unavailable')
  }
}

export function createRetiredReader(db, readRecovery) {
  const key = randomBytes(32)
  const sign = payload => createHmac('sha256', key).update(payload).digest()
  const list = db.prepare(`
    SELECT i.id, i.generation, e.site AS siteId, e.recorded_at AS retiredAt,
      CAST(e.sequence AS TEXT) AS retirementSequence
    FROM installation AS i
    JOIN enrollment_event AS e ON e.sequence = (
      SELECT sequence FROM enrollment_event WHERE id = i.id ORDER BY sequence DESC LIMIT 1
    )
    WHERE i.active = 0 AND e.generation = i.generation AND e.kind = 'retired'
      AND e.site IN (SELECT value FROM json_each(?))
      AND (? IS NULL OR e.site = ?)
      AND instr(lower(i.id), ?) > 0
      AND (? IS NULL OR i.generation = ?)
    ORDER BY e.recorded_at DESC, e.sequence DESC
  `)
  const history = db.prepare(`
    WITH ranked AS (
      SELECT id, kind, generation, site AS siteId, recorded_at AS recordedAt,
        row_number() OVER (PARTITION BY id ORDER BY sequence DESC) AS position
      FROM enrollment_event
      WHERE id IN (SELECT value FROM json_each(?))
        AND site IN (SELECT value FROM json_each(?))
    )
    SELECT id, kind, generation, siteId, recordedAt
    FROM ranked WHERE position <= ?
    ORDER BY id, position
  `)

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

  return ({ revision, allowed, admin }, params) => {
    if (!admin) fail(403, 'forbidden')
    const { q, site, cursor, from, to, generation, recovery, recoveryState, recoverySites } = parseRetiredQuery(params)
    const allowedSites = JSON.stringify([...allowed])
    const rows = list.all(allowedSites, site, site, q, generation, generation)
    const dateFiltered = from !== null || to !== null
    const candidates = dateFiltered ? rows.filter(({ retiredAt }) => {
      const instant = Date.parse(retiredAt)
      return Number.isFinite(instant) && (from === null || instant >= from)
        && (to === null || instant < to + dayMilliseconds)
    }) : rows
    const recoveryByRow = recoverySites || recoveryState !== null ? new Map() : null
    let siteSummary
    if (recoverySites) {
      const countsBySite = new Map()
      for (const row of candidates) {
        const { siteId } = row
        const state = readRecovery(row)
        recoveryByRow.set(row, state)
        if (!countsBySite.has(siteId)) {
          countsBySite.set(siteId, { siteId, pending: 0, confirmed: 0, unknown: 0 })
        }
        countsBySite.get(siteId)[state] += 1
      }
      siteSummary = [...countsBySite.keys()].sort().map(siteId => countsBySite.get(siteId))
    }
    const matching = recoveryState === null ? candidates : candidates.filter(row => {
      const state = recoverySites ? recoveryByRow.get(row) : readRecovery(row)
      if (state !== recoveryState) return false
      if (!recoverySites) recoveryByRow.set(row, state)
      return true
    })
    const conditions = dateFiltered ? [revision, q, site, matching, from, to] : [revision, q, site, matching]
    if (generation !== null) conditions.push(generation)
    if (recovery) conditions.push('recovery')
    if (recoveryState !== null) conditions.push(recoveryState)
    if (recoverySites) conditions.push('recoverySites', siteSummary, [...recoveryByRow])
    const binding = digest(conditions)
    const now = Date.now()
    const { issuedAt, offset } = cursor === null
      ? { issuedAt: now, offset: 0 }
      : readCursor(cursor, binding, now)
    const end = offset + pageSize
    const items = matching.slice(offset, end).map(row => {
      const { id, generation, siteId, retiredAt } = row
      return {
        id, generation, siteId, retiredAt, events: [],
        ...(recovery ? {
          recoveryAtRetirement: recoveryByRow === null ? readRecovery(row) : recoveryByRow.get(row),
        } : {}),
      }
    })
    const byId = new Map(items.map(item => [item.id, item]))
    if (items.length) {
      for (const { id, ...event } of history.all(JSON.stringify([...byId.keys()]), allowedSites, pageSize)) {
        byId.get(id).events.push(event)
      }
    }
    let nextCursor = null
    if (end < matching.length) {
      const payload = Buffer.from(JSON.stringify([binding, issuedAt, end])).toString('base64url')
      nextCursor = `${payload}.${sign(payload).toString('base64url')}`
    }
    return {
      scopeRevision: revision, total: matching.length, items, nextCursor,
      ...(generation === null ? {} : { generation }),
      ...(recovery ? { recovery: true } : {}),
      ...(recoveryState === null ? {} : { recoveryState }),
      ...(recoverySites ? { recoverySites: siteSummary } : {}),
    }
  }
}
