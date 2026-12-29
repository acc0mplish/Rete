import { auditConflict, initialAuditHead, maxAuditRecords } from './device-audit-checkpoint.mjs'
import { validateDeviceAuditRecord } from './device-audit-record.mjs'

export function encodeDeviceAuditRecord(record) {
  const { timestamp, event, module, reason, peer, session, summary, previous, hash } = record
  return JSON.stringify({ timestamp, event, module, reason, peer, session, summary, previous, hash })
}

export function prepareDeviceAuditRead(db) {
  // Read the tip and replay rows in one SQLite snapshot, including empty scopes.
  const read = db.prepare(`
    SELECT 0 AS sequence, next,
      CASE WHEN length(CAST(head AS BLOB)) = 64 THEN head END AS record
    FROM device_audit_tips
    WHERE organization = $organization AND id = $id AND generation = $generation
    UNION ALL
    SELECT sequence, NULL, record FROM (
      SELECT sequence, CASE WHEN length(CAST(record AS BLOB)) <= 1024 THEN record END AS record
      FROM device_audit_records
      WHERE organization = $organization AND id = $id AND generation = $generation
      ORDER BY sequence LIMIT ${maxAuditRecords + 1}
    )
    ORDER BY sequence
  `)

  return (scope, checkpoint) => {
    const rows = read.all(scope)
    const tip = rows[0]?.sequence === 0 ? rows.shift() : undefined
    if (rows.length > maxAuditRecords) auditConflict()

    let next = 1
    let head = initialAuditHead
    const hashes = [head]
    for (const row of rows) {
      if (row.sequence !== next || typeof row.record !== 'string') auditConflict()
      let record
      try {
        record = validateDeviceAuditRecord(JSON.parse(row.record))
      } catch {
        auditConflict()
      }
      if (record.previous !== head || encodeDeviceAuditRecord(record) !== row.record) auditConflict()
      head = record.hash
      hashes.push(head)
      next++
    }

    if ((tip === undefined && next !== 1) ||
        (tip !== undefined && (tip.next !== next || tip.record !== head)) ||
        (checkpoint !== undefined && hashes[checkpoint.next - 1] !== checkpoint.head)) {
      auditConflict()
    }
    return { next, head, hashes }
  }
}
