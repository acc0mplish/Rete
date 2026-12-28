import { requireReportWrite } from './report-write.mjs'

const leaseColumns = [
  'operation_id', 'attempt', 'id', 'generation', 'binding', 'request_id',
  'sequence', 'state', 'claimed_at', 'started_at', 'expires_at',
]

export function prepareLeaseWrite(db) {
  const totalChanges = db.prepare('SELECT total_changes() AS count')
  const readLease = db.prepare(`
    SELECT ${leaseColumns.join(', ')} FROM report_lease WHERE operation_id = ? AND attempt = ?
  `)
  const readAudit = db.prepare(`
    SELECT operation_id, attempt, state, recorded_at FROM report_lease_audit WHERE rowid = ?
  `)

  return (expected, write) => {
    const before = totalChanges.get().count
    const inserted = write()
    requireReportWrite(inserted)
    if (totalChanges.get().count - before !== 2) {
      throw new Error('Report lease write mismatch')
    }

    const lease = readLease.get(expected.operation_id, expected.attempt)
    const audit = readAudit.get(inserted.lastInsertRowid)
    if (!lease || leaseColumns.some(column => lease[column] !== expected[column]) ||
        !audit || audit.operation_id !== expected.operation_id || audit.attempt !== expected.attempt ||
        audit.state !== expected.state || audit.recorded_at !== expected.recorded_at) {
      throw new Error('Report lease write mismatch')
    }
  }
}
