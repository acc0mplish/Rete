import { auditConflict, initialAuditHead, isAuditHead, maxAuditRecords } from './device-audit-checkpoint.mjs'
import { validateDeviceAuditRecord } from './device-audit-record.mjs'

export function encodeDeviceAuditRecord(record) {
  const { timestamp, event, module, reason, peer, session, summary, previous, hash } = record
  return JSON.stringify({ timestamp, event, module, reason, peer, session, summary, previous, hash })
}

export function prepareDeviceAuditRead(db) {
  // Read the tip and replay rows in one SQLite snapshot, including empty scopes.
  const read = db.prepare(`
    SELECT 0 AS sequence, next, NULL AS receivedAt, NULL AS expired,
      CASE WHEN length(CAST(head AS BLOB)) = 64 THEN head END AS record
    FROM device_audit_tips
    WHERE organization = $organization AND id = $id AND generation = $generation
    UNION ALL
    SELECT -1, next, NULL, expired,
      CASE WHEN length(CAST(head AS BLOB)) = 64 THEN head END
    FROM device_audit_anchors
    WHERE organization = $organization AND id = $id AND generation = $generation
    UNION ALL
    SELECT sequence, NULL, received_at, NULL, record FROM (
      SELECT sequence, received_at,
        CASE WHEN length(CAST(record AS BLOB)) <= 1024 THEN record END AS record
      FROM device_audit_records
      WHERE organization = $organization AND id = $id AND generation = $generation
      ORDER BY sequence LIMIT ${maxAuditRecords + 1}
    )
    ORDER BY sequence
  `)

  return (scope, checkpoint) => {
    const rows = read.all(scope)
    const savedAnchor = rows[0]?.sequence === -1 ? rows.shift() : undefined
    const tip = rows[0]?.sequence === 0 ? rows.shift() : undefined
    if (rows.length > maxAuditRecords) auditConflict()
    if (savedAnchor && (!tip || !Number.isSafeInteger(savedAnchor.next) ||
        savedAnchor.next < 2 || savedAnchor.expired !== savedAnchor.next - 1 ||
        !isAuditHead(savedAnchor.record))) {
      auditConflict()
    }
    const anchor = savedAnchor
      ? { next: savedAnchor.next, head: savedAnchor.record }
      : { next: 1, head: initialAuditHead }

    let { next, head } = anchor
    const hashes = [head]
    for (const row of rows) {
      if (row.sequence !== next || typeof row.record !== 'string' ||
          (row.receivedAt !== null && (!Number.isSafeInteger(row.receivedAt) || row.receivedAt < 0)) ||
          next === Number.MAX_SAFE_INTEGER) auditConflict()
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
        (checkpoint !== undefined && hashes[checkpoint.next - anchor.next] !== checkpoint.head)) {
      auditConflict()
    }
    return { next, head, anchor, hashes, rows }
  }
}
