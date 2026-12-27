import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { actorHash, snapshotHash } from './receipts.mjs'
import { fail, isDeviceId } from './validation.mjs'

const pageSize = 20
const cursorLifetime = 5 * 60_000
const expired = () => fail(400, 'cursor-expired')

function parseQuery(params) {
  const query = new Map()
  for (const [key, value] of params) {
    if ((key !== 'device' && key !== 'cursor') || query.has(key) || value === '') fail(400, 'invalid-query')
    query.set(key, value)
  }
  const device = query.get('device') ?? null
  if (device !== null && (!isDeviceId(device) || /\s/u.test(device))) fail(400, 'invalid-query')
  return { device, cursor: query.get('cursor') ?? null }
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
    SELECT b.operation_id, b.started_at, t.id, t.generation, t.binding
    FROM report_watch_batch AS b
    JOIN report_watch_batch_target AS t ON t.operation_id = b.operation_id
    WHERE b.actor_hash = ?
    ORDER BY b.started_at DESC, b.operation_id ASC, t.ordinal ASC
  `)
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
    const { device, cursor } = parseQuery(params)
    const now = Date.now()
    const previous = cursor === null ? null : readCursor(cursor, now)
    const actor = actorHash(access.configured)
    const devices = new Map(readScopedDevices(access.allowed).map(saved => [saved.id, saved]))
    const snapshot = createHash('sha256').update(JSON.stringify([organizationId, actor, access.revision, device]))
    const offset = previous?.offset ?? 0
    const end = offset + pageSize
    const items = []
    let total = 0
    let batch = null

    function finishBatch({ operationId, startedAt, targets, oversized }) {
      if (oversized || targets.some(({ id, generation, binding }) => {
        const current = devices.get(id)
        return !current || current.generation !== generation || current.binding !== binding
      })) return
      if (device !== null && !targets.some(target => target.id === device)) return
      const summary = { operationId, startedAt, targetCount: targets.length, snapshotHash: snapshotHash(targets) }
      snapshot.update(JSON.stringify([summary, targets]))
      if (total >= offset && total < end) items.push(summary)
      total++
    }

    for (const { operation_id, started_at, id, generation, binding } of find.iterate(actor)) {
      if (!batch || batch.operationId !== operation_id) {
        if (batch) finishBatch(batch)
        batch = { operationId: operation_id, startedAt: started_at, targets: [], oversized: false }
      }
      if (batch.targets.length === 100) batch.oversized = true
      else batch.targets.push({ id, generation, binding })
    }
    if (batch) finishBatch(batch)

    const binding = snapshot.digest('hex')
    if (previous && previous.binding !== binding) expired()
    let nextCursor = null
    if (end < total) {
      const payload = Buffer.from(JSON.stringify([binding, previous?.issuedAt ?? now, end])).toString('base64url')
      nextCursor = `${payload}.${sign(payload).toString('base64url')}`
    }
    const result = audit.run(actor, new Date(now).toISOString(), items.length)
    if (result.changes !== 1) throw new Error('batch history audit insertion failed')
    return { scopeRevision: access.revision, total, items, nextCursor }
  }
}
