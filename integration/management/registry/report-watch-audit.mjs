import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { actorHash, isOperationId } from './receipts.mjs'

const pageSize = 20
const cursorLifetime = 5 * 60_000
const queryKeys = new Set(['operationId', 'state', 'cursor'])
const states = new Set(['waiting', 'received', 'cancelled', 'expired', 'interrupted'])

function parseQuery(params) {
  const seen = new Set()
  for (const [key, value] of params) {
    if (!queryKeys.has(key) || seen.has(key) || value === '') return null
    seen.add(key)
  }
  const operationId = params.get('operationId')
  const state = params.get('state')
  if ((operationId !== null && !isOperationId(operationId)) ||
      (state !== null && !states.has(state))) return null
  return { operationId, state, cursor: params.get('cursor') }
}

function readCursor(cursor, sign, now) {
  if (cursor.length > 512 || !/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{43}$/.test(cursor)) return null
  const [payload, signature] = cursor.split('.')
  const received = Buffer.from(signature, 'base64url')
  if (received.toString('base64url') !== signature || !timingSafeEqual(sign(payload), received)) return null
  const [snapshot, issuedAt, offset] = JSON.parse(Buffer.from(payload, 'base64url'))
  if (issuedAt > now || now - issuedAt >= cursorLifetime) return null
  return { snapshot, issuedAt, offset }
}

export function reconcileReportWatchAudit(db) {
  db.exec(`
    CREATE INDEX IF NOT EXISTS report_watch_audit_binding
      ON report_watch_audit (binding, ordinal DESC);
    CREATE TABLE IF NOT EXISTS report_watch_audit_access (
      actor_hash TEXT NOT NULL,
      organization_id TEXT NOT NULL,
      site_id TEXT NOT NULL,
      id TEXT NOT NULL,
      generation INTEGER NOT NULL,
      operation_id TEXT,
      state TEXT CHECK (state IN ('waiting', 'received', 'cancelled', 'expired', 'interrupted')),
      recorded_at TEXT NOT NULL,
      result TEXT NOT NULL CHECK (result IN ('ok', 'invalid-query', 'cursor-expired')),
      returned_count INTEGER NOT NULL CHECK (returned_count BETWEEN 0 AND 20)
    ) STRICT;
  `)
}

export function createReportWatchAudit(db, organizationId) {
  const cursorKey = randomBytes(32)
  const sign = payload => createHmac('sha256', cursorKey).update(payload).digest()
  const scoped = 'FROM report_watch_audit WHERE binding = ? AND id = ? AND generation = ?'
  const findOperation = db.prepare(`SELECT 1 ${scoped} AND operation_id = ? LIMIT 1`)
  const find = db.prepare(`
    SELECT CAST(ordinal AS TEXT) AS event_ordinal, operation_id AS operationId, state,
      CASE WHEN state IN ('waiting', 'cancelled')
        THEN CASE WHEN actor = ? THEN 'self' ELSE 'admin' END
        ELSE 'system' END AS actor,
      recorded_at AS recordedAt, CASE WHEN state = 'received' THEN sequence END AS sequence
    ${scoped} AND (? IS NULL OR operation_id = ?) AND (? IS NULL OR state = ?)
    ORDER BY ordinal DESC
  `)
  const insert = db.prepare(`
    INSERT INTO report_watch_audit_access
      (actor_hash, organization_id, site_id, id, generation, operation_id, state,
       recorded_at, result, returned_count)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `)

  return ({ configured, revision: scopeRevision }, saved, revision, params) => {
    const { id, generation, site, fingerprint, binding } = saved
    const query = parseQuery(params)
    const actor = actorHash(configured)
    const now = Date.now()

    // Expected errors return through the transaction so their access records commit.
    function audit(result, page) {
      const operationId = query?.operationId
      const scopedOperation = operationId && findOperation.get(binding, id, generation, operationId)
        ? operationId : null
      const { changes } = insert.run(actor, organizationId, site, id, generation, scopedOperation,
        query?.state ?? null, new Date(now).toISOString(), result, page?.items.length ?? 0)
      if (changes !== 1) throw new Error('report watch audit access insertion failed')
      return result === 'ok' ? { page } : { error: result }
    }

    if (!query) return audit('invalid-query')
    const { operationId, state, cursor } = query
    const previous = cursor === null ? null : readCursor(cursor, sign, now)
    if (cursor !== null && previous === null) return audit('cursor-expired')

    const snapshot = createHash('sha256').update(JSON.stringify([
      organizationId, actor, scopeRevision, id, generation, site, fingerprint, binding, revision, operationId, state,
    ]))
    const offset = previous?.offset ?? 0
    const end = offset + pageSize
    let total = 0
    const items = []
    for (const { event_ordinal, ...item } of find.iterate(
      actor, binding, id, generation, operationId, operationId, state, state,
    )) {
      snapshot.update(JSON.stringify([event_ordinal, item]))
      if (total >= offset && total < end) items.push(item)
      total++
    }

    const digest = snapshot.digest('base64url')
    if (previous && previous.snapshot !== digest) return audit('cursor-expired')
    let nextCursor = null
    if (end < total) {
      const payload = Buffer.from(JSON.stringify([digest, previous?.issuedAt ?? now, end])).toString('base64url')
      nextCursor = `${payload}.${sign(payload).toString('base64url')}`
    }
    return audit('ok', { scopeRevision, id, generation, revision, total, items, nextCursor })
  }
}
