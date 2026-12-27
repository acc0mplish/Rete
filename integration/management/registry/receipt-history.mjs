import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { actorHash, isOperationId, receiptColumns, receiptTargets, snapshotHash } from './receipts.mjs'
import { fail, isDeviceId } from './validation.mjs'

const pageSize = 20
const cursorLifetime = 5 * 60_000
const queryKeys = new Set(['device', 'operationId', 'cursor'])
const expired = () => fail(400, 'cursor-expired')

function parseQuery(params) {
  const query = new Map()
  for (const [key, value] of params) {
    if (!queryKeys.has(key) || query.has(key) || value === '') fail(400, 'invalid-query')
    query.set(key, value)
  }
  const device = query.get('device') ?? null
  const operationId = query.get('operationId') ?? null
  if ((device !== null && (!isDeviceId(device) || /\s/u.test(device))) ||
      (operationId !== null && !isOperationId(operationId))) fail(400, 'invalid-query')
  return { device, operationId, cursor: query.get('cursor') ?? null }
}

export function reconcileReceiptAudit(db) {
  db.exec(`
    CREATE INDEX IF NOT EXISTS assignment_receipt_actor_order
      ON assignment_receipt (actor_hash, completed_at DESC, operation_id);
    CREATE TABLE IF NOT EXISTS assignment_receipt_audit (
      received_at TEXT NOT NULL,
      actor TEXT NOT NULL,
      organization_id TEXT NOT NULL,
      action TEXT NOT NULL CHECK (action IN ('list', 'detail')),
      operation_id TEXT,
      returned_count INTEGER NOT NULL CHECK (returned_count BETWEEN 0 AND 20),
      CHECK ((action = 'list' AND operation_id IS NULL) OR
             (action = 'detail' AND operation_id IS NOT NULL AND returned_count = 1))
    ) STRICT;
  `)
}

export function createReceiptHistory(db, organizationId, readScopedDevices) {
  const key = randomBytes(32)
  const sign = payload => createHmac('sha256', key).update(payload).digest()
  const find = db.prepare(`
    SELECT ${receiptColumns} FROM assignment_receipt
    WHERE actor_hash = ? ORDER BY completed_at DESC, operation_id ASC
  `)
  const insert = db.prepare(`
    INSERT INTO assignment_receipt_audit
      (received_at, actor, organization_id, action, operation_id, returned_count)
    VALUES (?, ?, ?, ?, ?, ?)
  `)

  function audit({ configured }, action, operationId, count) {
    const result = insert.run(new Date().toISOString(), configured.id, organizationId, action, operationId, count)
    if (result.changes !== 1) throw new Error('receipt audit insertion failed')
  }

  function readCursor(cursor, now) {
    if (cursor.length > 512 || !/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{43}$/.test(cursor)) expired()
    const [payload, signature] = cursor.split('.')
    const received = Buffer.from(signature, 'base64url')
    if (!timingSafeEqual(sign(payload), received) || received.toString('base64url') !== signature) expired()
    const [binding, issuedAt, offset] = JSON.parse(Buffer.from(payload, 'base64url'))
    if (issuedAt > now || now - issuedAt >= cursorLifetime) expired()
    return { binding, issuedAt, offset }
  }

  function list(access, params) {
    if (!access.admin) fail(403, 'forbidden')
    const { device, operationId, cursor } = parseQuery(params)
    const now = Date.now()
    const previous = cursor === null ? null : readCursor(cursor, now)
    const devices = new Map(readScopedDevices(access.allowed).map(saved => [saved.id, saved]))
    const snapshot = createHash('sha256').update(JSON.stringify([access.revision, device, operationId]))
    const matching = []
    const owner = actorHash(access.configured)
    const currentBinding = (id, generation) => {
      const current = devices.get(id)
      return current?.generation === generation ? current : null
    }
    for (const saved of find.iterate(owner)) {
      const targets = receiptTargets(saved, owner, currentBinding)
      if (!targets) continue
      const summary = {
        operationId: saved.operation_id, completedAt: saved.completed_at,
        targetCount: targets.length, updated: saved.updated, snapshotHash: snapshotHash(targets),
      }
      snapshot.update(JSON.stringify(summary))
      if ((operationId === null || operationId === summary.operationId) &&
          (device === null || targets.some(target => target.id === device))) matching.push(summary)
    }

    const binding = snapshot.digest('hex')
    if (previous && previous.binding !== binding) expired()
    const offset = previous?.offset ?? 0
    const end = offset + pageSize
    const items = matching.slice(offset, end)
    let nextCursor = null
    if (end < matching.length) {
      const payload = Buffer.from(JSON.stringify([binding, previous?.issuedAt ?? now, end])).toString('base64url')
      nextCursor = `${payload}.${sign(payload).toString('base64url')}`
    }
    audit(access, 'list', null, items.length)
    return { scopeRevision: access.revision, total: matching.length, items, nextCursor }
  }

  return { audit, list }
}
