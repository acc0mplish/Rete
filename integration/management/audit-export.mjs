import { randomUUID } from 'node:crypto'
import { fail } from './registry/validation.mjs'

const snapshotLifetime = 300_000

export function prepareAuditExport({ transact, resolve, read, receipt, permissionDenial, clock, snapshots }) {
  return (principal, snapshot) => {
    const correlationId = randomUUID()
    const saved = snapshots.get(snapshot)
    let actor = null
    let time
    try {
      const result = transact(() => {
        time = clock()
        const context = saved && resolve(principal, saved.query)
        actor = context?.actor ?? null
        const live = context?.canQuery === true && context.canExport === true && context.binding === saved.binding &&
          time >= saved.issuedAt && time - saved.issuedAt < snapshotLifetime
        let payload = null
        let outcome = 'denied'

        if (live) {
          // Compare the current verified source before releasing the immutable snapshot.
          const current = read(saved.query, context)
          if (current.version === saved.version) {
            payload = JSON.stringify({ version: 1, rows: snapshot.rows })
            outcome = 'exported'
          }
        }
        if (context && (!context.canQuery || !context.canExport)) {
          permissionDenial(correlationId, 'export', context, time)
        }
        receipt({
          correlationId, actor, scope: payload === null ? null : context.receiptScope,
          time, outcome, rowCount: payload === null ? 0 : snapshot.rows.length,
        })
        return payload
      })
      if (result === null) return Object.freeze({ status: 'denied', correlationId })
      return Object.freeze({ status: 'exported', correlationId, payload: result })
    } catch {
      // The failed transaction released no payload. Record the failure if storage permits.
      try {
        transact(() => receipt({
          correlationId, actor, scope: null, time: time ?? clock(), outcome: 'unavailable', rowCount: 0,
        }))
      } catch {
        fail(503, 'unavailable')
      }
      return Object.freeze({ status: 'unavailable', correlationId })
    }
  }
}
