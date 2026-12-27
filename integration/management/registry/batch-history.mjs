import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { prepareBatchIntegrity } from './batch-integrity.mjs'
import { actorHash, snapshotHash } from './receipts.mjs'
import { timeTransition } from './report-watch.mjs'
import { requireReportWrite } from './report-write.mjs'
import { fail, isDeviceId } from './validation.mjs'

const pageSize = 20
const cursorLifetime = 5 * 60_000
const expired = () => fail(400, 'cursor-expired')
const attentionStates = new Set(['expired', 'interrupted', 'cancelled', 'suspended', 'busy'])
const states = new Set(['waiting', 'received', ...attentionStates, 'attention'])

function parseQuery(params) {
  const query = new Map()
  for (const [key, value] of params) {
    if (!['device', 'cursor', 'state'].includes(key) || query.has(key) || value === '') fail(400, 'invalid-query')
    query.set(key, value)
  }
  const device = query.get('device') ?? null
  if (device !== null && (!isDeviceId(device) || /\s/u.test(device))) fail(400, 'invalid-query')
  const state = query.get('state') ?? null
  if (state !== null && !states.has(state)) fail(400, 'invalid-query')
  return { device, state, cursor: query.get('cursor') ?? null }
}

export function reconcileBatchHistory(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS report_watch_history_audit (
      actor_hash TEXT NOT NULL,
      recorded_at TEXT NOT NULL,
      returned_count INTEGER NOT NULL CHECK (returned_count BETWEEN 0 AND 20)
    ) STRICT;
  `)
}

export function createBatchHistory(db, organizationId, readScopedDevices) {
  const key = randomBytes(32)
  const sign = payload => createHmac('sha256', key).update(payload).digest()
  const find = db.prepare(`
    SELECT operation_id, actor_hash, started_at FROM report_watch_batch
    WHERE actor_hash = ?
    ORDER BY started_at DESC, operation_id ASC
  `)
  const integrity = prepareBatchIntegrity(db)
  const audit = db.prepare(`
    INSERT INTO report_watch_history_audit (actor_hash, recorded_at, returned_count)
    VALUES (?, ?, ?)
  `)

  function readCursor(cursor, now) {
    if (cursor.length > 512 || !/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{43}$/.test(cursor)) expired()
    const [payload, signature] = cursor.split('.')
    const received = Buffer.from(signature, 'base64url')
    if (!timingSafeEqual(sign(payload), received) || received.toString('base64url') !== signature) expired()
    const [binding, issuedAt, offset] = JSON.parse(Buffer.from(payload, 'base64url'))
    if (issuedAt > now || now - issuedAt >= cursorLifetime) expired()
    return { binding, issuedAt, offset }
  }

  return (access, params) => {
    if (!access.admin) fail(403, 'forbidden')
    const { device, state, cursor } = parseQuery(params)
    const now = Date.now()
    const asOf = new Date(now).toISOString()
    const previous = cursor === null ? null : readCursor(cursor, now)
    const actor = actorHash(access.configured)
    const devices = new Map(readScopedDevices(access.allowed).map(saved => [saved.id, saved]))
    const snapshot = createHash('sha256').update(JSON.stringify([organizationId, actor, access.revision, device]))
    if (state !== null) snapshot.update(JSON.stringify(state))
    const offset = previous?.offset ?? 0
    const end = offset + pageSize
    const items = []
    let total = 0
    for (const batch of find.iterate(actor)) {
      const rows = integrity.readExisting(batch)
      if (!rows || rows.some(({ id, generation, binding }) => {
        const current = devices.get(id)
        return !current || current.generation !== generation || current.binding !== binding
      })) continue
      if (state === null) {
        if (device !== null && !rows.some(row => row.id === device)) continue
      } else {
        const matches = []
        for (const row of rows) {
          if (device !== null && row.id !== device) continue
          const projectedState = row.exclusion ?? (timeTransition(row, asOf) ?? row).state
          if (state === projectedState || (state === 'attention' && attentionStates.has(projectedState))) {
            matches.push([row.id, projectedState])
          }
        }
        if (matches.length === 0) continue
        snapshot.update(JSON.stringify(matches))
      }
      const targets = rows.map(({ id, generation, binding }) => ({ id, generation, binding }))
      const summary = {
        operationId: batch.operation_id, startedAt: batch.started_at,
        targetCount: targets.length, snapshotHash: snapshotHash(targets),
      }
      snapshot.update(JSON.stringify([summary, targets]))
      if (total >= offset && total < end) items.push(summary)
      total++
    }

    const binding = snapshot.digest('hex')
    if (previous && previous.binding !== binding) expired()
    let nextCursor = null
    if (end < total) {
      const payload = Buffer.from(JSON.stringify([binding, previous?.issuedAt ?? now, end])).toString('base64url')
      nextCursor = `${payload}.${sign(payload).toString('base64url')}`
    }
    requireReportWrite(audit.run(actor, asOf, items.length))
    return { scopeRevision: access.revision, total, items, nextCursor, ...(state === null ? {} : { state }) }
  }
}
