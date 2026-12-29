import { isOperationId } from './receipts.mjs'
import { requireSupportWrite, supportTransaction } from './support-receipts.mjs'
import { fail, isDeviceId, isSiteId } from './validation.mjs'

const outcomes = ['complete', 'failed', 'cancelled', 'revoked']
const maxFiles = 128
const maxBytes = 64 * 1024 * 1024
const forbidden = () => fail(403, 'forbidden')
const unavailable = () => fail(503, 'unavailable')
const validHash = value => typeof value === 'string' && value.length === 64 && /^[0-9a-f]{64}$/.test(value)

function exactFields(value, keys, invalid) {
  if (!value || ![Object.prototype, null].includes(Object.getPrototypeOf(value)) ||
      Reflect.ownKeys(value).length !== keys.length) invalid()
  return Object.fromEntries(keys.map(key => {
    const descriptor = Object.getOwnPropertyDescriptor(value, key)
    if (!descriptor?.enumerable || !Object.hasOwn(descriptor, 'value')) invalid()
    return [key, descriptor.value]
  }))
}

function bounded(value, max) {
  return Number.isSafeInteger(value) && value >= 0 && value <= max
}

function summaryOf(value, invalid) {
  const { decision, ...totals } = exactFields(value, ['decision', 'approved', ...outcomes], invalid)
  if (!['approved', 'retryApproved'].includes(decision)) invalid()
  const summary = { decision }
  for (const [key, raw] of Object.entries(totals)) {
    const { count, bytes } = exactFields(raw, ['count', 'bytes'], invalid)
    if (!bounded(count, maxFiles) || !bounded(bytes, maxBytes) || (!count && bytes)) invalid()
    summary[key] = Object.freeze({ count, bytes })
  }
  const count = outcomes.reduce((sum, key) => sum + summary[key].count, 0)
  const bytes = outcomes.reduce((sum, key) => sum + summary[key].bytes, 0)
  if (count < 1 || count !== summary.approved.count || bytes > summary.approved.bytes ||
      (summary.complete.count === count && bytes !== summary.approved.bytes) ||
      (summary.revoked.count && summary.cancelled.count)) invalid()
  return Object.freeze(summary)
}

function scopeKey(scope) {
  const { organizationId, siteId, id, generation, binding } = scope ?? {}
  if (!isDeviceId(organizationId) || !isSiteId(siteId) || !isDeviceId(id) ||
      !Number.isSafeInteger(generation) || generation < 1 || !isOperationId(binding)) forbidden()
  return JSON.stringify([organizationId, siteId, id, generation, binding])
}

// The caller supplies authenticated contexts and a trusted, current receipt lookup.
export function createTransferAuditStore(db, { resolveReceipt }) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS transfer_audit_summary (
      operation_id TEXT PRIMARY KEY NOT NULL,
      scope TEXT NOT NULL,
      summary TEXT NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS transfer_audit_admin (
      operation_id TEXT PRIMARY KEY NOT NULL,
      actor_hash TEXT NOT NULL,
      recorded_at TEXT NOT NULL
    ) STRICT;
  `)
  const insert = db.prepare('INSERT INTO transfer_audit_summary VALUES (?, ?, ?)')
  const append = db.prepare('INSERT INTO transfer_audit_admin VALUES (?, ?, ?)')
  const find = db.prepare(`
    SELECT scope, summary FROM transfer_audit_summary WHERE operation_id = ?
  `)
  const findLedger = db.prepare(`
    SELECT actor_hash AS actorHash, recorded_at AS recordedAt
    FROM transfer_audit_admin WHERE operation_id = ?
  `)
  const totalChanges = db.prepare('SELECT total_changes() AS count')

  function requireScope(context, operationId, role) {
    if (context?.kind !== role || context.revoked === true || !isOperationId(operationId)) forbidden()
    return scopeKey(context.scope)
  }

  function readScoped(scope, operationId) {
    const saved = find.get(operationId)
    if (!saved || saved.scope !== scope) fail(404, 'not-found')
    return saved
  }

  return {
    collect(context, operationId, payload) {
      const scope = requireScope(context, operationId, 'device')
      const summary = summaryOf(payload, () => fail(400, 'invalid-transfer-audit'))
      const encoded = JSON.stringify(summary)
      return supportTransaction(db, () => {
        const receipt = resolveReceipt(operationId)
        if (receipt?.operationId !== operationId || scopeKey(receipt.scope) !== scope ||
            !validHash(receipt.actorHash)) forbidden()
        if (JSON.stringify(summaryOf(receipt.summary, unavailable)) !== encoded) {
          fail(409, 'transfer-receipt-mismatch')
        }

        const prior = find.get(operationId)
        if (prior) {
          if (prior.scope !== scope) forbidden()
          if (prior.summary !== encoded || findLedger.get(operationId)?.actorHash !== receipt.actorHash) {
            fail(409, 'transfer-audit-conflict')
          }
          return Object.freeze({ accepted: 0, duplicate: 1 })
        }

        const before = totalChanges.get().count
        const recordedAt = new Date().toISOString()
        requireSupportWrite(insert.run(operationId, scope, encoded))
        requireSupportWrite(append.run(operationId, receipt.actorHash, recordedAt))
        const saved = find.get(operationId)
        const ledger = findLedger.get(operationId)
        if (totalChanges.get().count - before !== 2 || saved?.scope !== scope || saved.summary !== encoded ||
            ledger?.actorHash !== receipt.actorHash || ledger.recordedAt !== recordedAt) unavailable()
        return Object.freeze({ accepted: 1, duplicate: 0 })
      })
    },
    readSummary(context, operationId) {
      const role = context?.kind === 'administrator' ? 'administrator' : 'organization-reader'
      const scope = requireScope(context, operationId, role)
      const { summary } = readScoped(scope, operationId)
      return summaryOf(JSON.parse(summary), unavailable)
    },
    readLedger(context, operationId) {
      const scope = requireScope(context, operationId, 'administrator')
      readScoped(scope, operationId)
      const row = findLedger.get(operationId)
      if (!validHash(row?.actorHash)) unavailable()
      return Object.freeze({ operationId, action: 'transfer-audit-collected', ...row })
    },
  }
}
