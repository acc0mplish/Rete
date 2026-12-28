import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { fieldRecoveryStates, verifyFieldRecoveryHistory } from './field-recovery.mjs'
import { fail } from './validation.mjs'

const pageSize = 20
const cursorLifetime = 5 * 60_000
const queryKeys = new Set(['q', 'site', 'state', 'cursor'])

function parseQuery(params) {
  const seen = new Set()
  for (const [key, value] of params) {
    if (!queryKeys.has(key) || seen.has(key) || value === '') fail(400, 'invalid-query')
    seen.add(key)
  }
  const q = params.get('q') ?? ''
  const state = params.get('state') ?? 'all'
  if (q.length > 64 || /[^A-Za-z0-9_-]/.test(q) ||
      (state !== 'all' && !fieldRecoveryStates.includes(state))) fail(400, 'invalid-query')
  return { q: q.toLowerCase(), site: params.get('site'), state, cursor: params.get('cursor') }
}

export function reconcileFieldQueue(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS field_recovery_queue_audit (
      actor_hash TEXT NOT NULL,
      recorded_at TEXT NOT NULL,
      matched_count INTEGER NOT NULL CHECK (matched_count >= 0),
      returned_count INTEGER NOT NULL CHECK (returned_count BETWEEN 0 AND 20 AND returned_count <= matched_count)
    ) STRICT
  `)
}

export function createFieldQueue({ db, scope, transact, readSuspended, devices, authorize }) {
  const key = randomBytes(32)
  const sign = payload => createHmac('sha256', key).update(payload).digest()
  const targetJoin = `
      ON history.binding = json_extract(target.value, '$[0]')
      AND history.report_control_revision = json_extract(target.value, '$[1]')
  `
  const readEvents = db.prepare(`
    SELECT history.*
    FROM json_each(?) AS target CROSS JOIN field_recovery_event AS history ${targetJoin}
    ORDER BY history.sequence
  `)
  const readTransitions = db.prepare(`
    SELECT history.*
    FROM json_each(?) AS target CROSS JOIN field_recovery_audit AS history ${targetJoin}
    WHERE history.action <> 'read'
  `)
  const insertAudit = db.prepare(`
    INSERT INTO field_recovery_queue_audit (actor_hash, recorded_at, matched_count, returned_count)
    VALUES (?, ?, ?, ?)
  `)
  const readAudit = db.prepare('SELECT * FROM field_recovery_queue_audit WHERE rowid = ?')
  const changes = db.prepare('SELECT total_changes() AS count')

  function groupByBinding(rows) {
    const groups = new Map()
    for (const row of rows) {
      if (!groups.has(row.binding)) groups.set(row.binding, [])
      groups.get(row.binding).push(row)
    }
    return groups
  }

  function readCursor(cursor, binding, now) {
    if (cursor.length > 512 || !/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{43}$/.test(cursor)) {
      fail(400, 'cursor-expired')
    }
    const [payload, signature] = cursor.split('.')
    const received = Buffer.from(signature, 'base64url')
    if (received.toString('base64url') !== signature || !timingSafeEqual(sign(payload), received)) {
      fail(400, 'cursor-expired')
    }
    const [savedBinding, issuedAt, offset] = JSON.parse(Buffer.from(payload, 'base64url'))
    if (savedBinding !== binding || issuedAt > now || now - issuedAt >= cursorLifetime) {
      fail(400, 'cursor-expired')
    }
    return { issuedAt, offset }
  }

  function audit(actor, now, total, returned) {
    const recordedAt = new Date(now).toISOString()
    const before = changes.get().count
    const inserted = insertAudit.run(actor, recordedAt, total, returned)
    if (inserted.changes !== 1 || changes.get().count - before !== 1) fail(503, 'unavailable')
    const saved = readAudit.get(inserted.lastInsertRowid)
    if (!saved || saved.actor_hash !== actor || saved.recorded_at !== recordedAt ||
        saved.matched_count !== total || saved.returned_count !== returned) fail(503, 'unavailable')
  }

  function readQueue(member, params) {
    const access = scope(member)
    const actor = authorize(access)
    const { revision: scopeRevision, allowed } = access
    const { q, site, state, cursor } = parseQuery(params)
    const matching = readSuspended(allowed).filter(saved =>
      (site === null || saved.site === site) && saved.id.toLowerCase().includes(q))
    const targets = JSON.stringify(matching.map(saved => {
      const round = saved.report_control_revision
      if (!Number.isSafeInteger(round) || round < 1) fail(503, 'unavailable')
      return [saved.binding, round]
    }))
    const events = groupByBinding(readEvents.all(targets))
    const transitions = groupByBinding(readTransitions.all(targets))
    const counts = { none: 0, pending: 0, confirmed: 0 }
    const results = []
    const snapshot = matching.map(saved => {
      const history = verifyFieldRecoveryHistory(saved, events.get(saved.binding) ?? [],
        transitions.get(saved.binding) ?? [])
      const currentState = fieldRecoveryStates[history.length]
      counts[currentState]++
      const item = {
        id: saved.id, name: devices.get(saved.id).name, siteId: saved.site, generation: saved.generation,
        state: currentState, changedAt: history.at(-1)?.recorded_at ?? null,
      }
      if (state === 'all' || state === currentState) results.push(item)
      return [saved.binding, saved.report_control_revision, item]
    })
    const binding = createHash('sha256')
      .update(JSON.stringify([actor, scopeRevision, q, site, state, snapshot])).digest('base64url')
    const now = Date.now()
    const { issuedAt, offset } = cursor === null
      ? { issuedAt: now, offset: 0 }
      : readCursor(cursor, binding, now)
    const end = offset + pageSize
    const items = results.slice(offset, end)
    let nextCursor = null
    if (end < results.length) {
      const payload = Buffer.from(JSON.stringify([binding, issuedAt, end])).toString('base64url')
      nextCursor = `${payload}.${sign(payload).toString('base64url')}`
    }
    audit(actor, now, results.length, items.length)
    return { scopeRevision, total: results.length, counts, items, nextCursor }
  }

  return (member, params) => {
    try {
      return transact(() => readQueue(member, params))
    } catch (error) {
      if (error.code?.startsWith('ERR_SQLITE') || error.code === 'ERR_OUT_OF_RANGE') fail(503, 'unavailable')
      throw error
    }
  }
}
