import { randomUUID } from 'node:crypto'
import { parseAuditQuery, prepareAuditQuery } from './audit-query.mjs'
import { prepareAuditExport } from './audit-export.mjs'
import { prepareAuditReceipts } from './audit-receipts.mjs'
import { fail, isDeviceId, isSiteId } from './registry/validation.mjs'

function boundedText(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= 512 && !/[\p{Cc}\p{Cs}]/u.test(value)
}

export function createAuditOperator({ db, verifyContext, now = Date.now }) {
  const read = prepareAuditQuery(db)
  const { receipt, permissionDenial } = prepareAuditReceipts(db)
  const snapshots = new WeakMap()

  function clock() {
    const time = now()
    if (!Number.isSafeInteger(time) || time < 0 || time > 253_402_300_799_999) fail(503, 'unavailable')
    return time
  }

  function transact(operation) {
    db.exec('BEGIN IMMEDIATE')
    try {
      const result = operation()
      db.exec('COMMIT')
      return result
    } catch (error) {
      if (db.isTransaction) db.exec('ROLLBACK')
      throw error
    }
  }

  function resolve(principal, query) {
    const context = verifyContext(principal, query)
    if (!context) return null
    const { issuer, subject, role, id: actorId } = context.actor ?? {}
    const { organization, site, group, revision, permissionRevision, binding: deviceBinding,
      id, generation, teamId, canQuery, canExport, checkpoint = null } = context
    if (role !== 'admin' || !isDeviceId(actorId) || !boundedText(issuer) || !boundedText(subject) ||
        !isDeviceId(organization) || !isSiteId(site) || (group !== null && !boundedText(group)) ||
        !boundedText(revision) || !boundedText(permissionRevision) || !boundedText(deviceBinding) ||
        id !== query.id || generation !== query.generation || teamId !== query.teamId ||
        typeof canQuery !== 'boolean' || typeof canExport !== 'boolean') return null

    const actor = { id: actorId, issuer, subject, role }
    const scope = { organization, site, group, id, generation, teamId, revision, permissionRevision }
    return {
      actor, organization, site, revision, checkpoint, canQuery, canExport,
      binding: JSON.stringify([actor, scope, deviceBinding, canExport]),
      receiptScope: JSON.stringify(scope),
    }
  }

  return Object.freeze({
    query(principal, input) {
      const query = parseAuditQuery(input)
      try {
        const preview = transact(() => {
          const context = resolve(principal, query)
          if (!context) fail(403, 'denied')
          const issuedAt = clock()
          if (!context.canQuery) {
            permissionDenial(randomUUID(), 'query', context, issuedAt)
            return null
          }
          const { rows, version } = read(query, context)
          const snapshot = Object.freeze({ rows })
          snapshots.set(snapshot, { query, issuedAt, version, binding: context.binding })
          return snapshot
        })
        // Report the denial only after its audit record commits.
        if (!preview) fail(403, 'denied')
        return preview
      } catch (error) {
        if (error?.status === 403 && error.code === 'denied') fail(403, 'denied')
        if (error?.status === 400 && error.code === 'query-limit') fail(400, 'query-limit')
        fail(503, 'unavailable')
      }
    },
    export: prepareAuditExport({
      transact, resolve, read, receipt, permissionDenial, clock, snapshots,
    }),
  })
}
