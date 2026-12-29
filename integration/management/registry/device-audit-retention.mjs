import { validateAuditCheckpoint } from './device-audit-checkpoint.mjs'
import { fail } from './validation.mjs'

const dayMs = 86_400_000n

export function prepareRetentionSchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS device_audit_anchors (
      organization TEXT NOT NULL,
      id TEXT NOT NULL,
      generation INTEGER NOT NULL,
      next INTEGER NOT NULL CHECK (next > 1),
      head TEXT NOT NULL,
      expired INTEGER NOT NULL CHECK (expired = next - 1),
      PRIMARY KEY (organization, id, generation)
    ) STRICT, WITHOUT ROWID;
  `)
  const columns = db.prepare('PRAGMA table_info(device_audit_records)').all()
  if (!columns.some(column => column.name === 'received_at')) {
    db.exec(`
      ALTER TABLE device_audit_records ADD COLUMN received_at INTEGER
        CHECK (received_at BETWEEN 0 AND 9007199254740991)
    `)
  }
}

export function readAuditClock(now) {
  const time = now()
  if (!Number.isSafeInteger(time) || time < 0) fail(503, 'unavailable')
  return time
}

export function prepareDeviceAuditRetention(db, read, now) {
  const totalChanges = db.prepare('SELECT total_changes() AS count')
  const remove = db.prepare(`
    DELETE FROM device_audit_records
    WHERE organization = $organization AND id = $id AND generation = $generation
      AND sequence >= $first AND sequence < $next
  `)
  const saveAnchor = db.prepare(`
    INSERT INTO device_audit_anchors (organization, id, generation, next, head, expired)
    VALUES ($organization, $id, $generation, $next, $head, $expired)
    ON CONFLICT (organization, id, generation) DO UPDATE
    SET next = excluded.next, head = excluded.head, expired = excluded.expired
  `)

  // A savepoint also works inside a caller-owned transaction.
  return (scope, days, checkpoint, verify) => {
    if (!Number.isSafeInteger(days) || days < 1) fail(400, 'invalid-audit')
    const snapshot = validateAuditCheckpoint(checkpoint)
    db.exec('SAVEPOINT device_audit_expiration')
    try {
      const cutoff = BigInt(readAuditClock(now)) - BigInt(days) * dayMs
      const current = read(scope, snapshot)
      let expired = 0
      for (const row of current.rows) {
        if (row.sequence >= snapshot.next || row.receivedAt === null ||
            BigInt(row.receivedAt) > cutoff) break
        expired++
      }

      const anchor = {
        next: current.anchor.next + expired,
        head: current.hashes[expired],
      }
      verify?.(current, anchor)
      if (expired > 0) {
        const before = totalChanges.get().count
        if (remove.run({ ...scope, first: current.anchor.next, next: anchor.next }).changes !== expired ||
            saveAnchor.run({ ...scope, ...anchor, expired: anchor.next - 1 }).changes !== 1 ||
            totalChanges.get().count - before !== expired + 1) {
          fail(503, 'unavailable')
        }
        const saved = read(scope, anchor)
        if (saved.anchor.next !== anchor.next || saved.next !== current.next ||
            saved.head !== current.head) fail(503, 'unavailable')
      }
      db.exec('RELEASE device_audit_expiration')
      return { expired, anchor, next: current.next, head: current.head }
    } catch (error) {
      db.exec('ROLLBACK TO device_audit_expiration')
      db.exec('RELEASE device_audit_expiration')
      throw error
    }
  }
}
