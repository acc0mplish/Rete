import { createDeviceAuditCheckpoints } from './device-audit-checkpoints.mjs'
import { prepareExpiryEvidence } from './device-audit-expiry-evidence.mjs'
import { auditConflict, validateAuditCheckpoint } from './registry/device-audit-checkpoint.mjs'
import { prepareDeviceAuditRead } from './registry/device-audit-read.mjs'
import { fail, isDeviceId } from './registry/validation.mjs'

// The collector and independently controlled ledger use dedicated connections.
export function createAuditLifecycle(ledger, collector, options) {
  const { record, expire } = createDeviceAuditCheckpoints(ledger, collector, options)
  const evidence = prepareExpiryEvidence(ledger)
  const read = prepareDeviceAuditRead(collector)
  const latest = ledger.prepare(`
    SELECT next, head FROM main.device_audit_checkpoints
    WHERE organization = $organization AND id = $id AND generation = $generation
    ORDER BY next DESC LIMIT 1
  `)

  function verify(scope) {
    const { organization, id, generation } = scope ?? {}
    if (typeof organization !== 'string' || organization.length === 0 ||
        !isDeviceId(id) || !Number.isSafeInteger(generation) || generation < 1) {
      fail(400, 'invalid-audit')
    }
    const key = { organization, id, generation }
    let started = false
    try {
      if (ledger.isTransaction || collector.isTransaction) fail(503, 'unavailable')
      ledger.exec('BEGIN')
      started = true
      const saved = latest.get(key)
      if (!saved) auditConflict()
      const checkpoint = validateAuditCheckpoint({ ...saved })
      const snapshot = read(key, checkpoint)
      evidence.verify(key, snapshot, checkpoint)
      if (snapshot.next !== checkpoint.next || snapshot.head !== checkpoint.head) auditConflict()
      const anchor = Object.freeze(snapshot.anchor)
      const result = Object.freeze({ checkpoint, anchor, expired: anchor.next - 1 })
      ledger.exec('COMMIT')
      return result
    } catch (error) {
      if (started && ledger.isTransaction) ledger.exec('ROLLBACK')
      if (error?.status === 409) throw error
      fail(503, 'unavailable')
    }
  }

  return Object.freeze({ record, expire, verify })
}
