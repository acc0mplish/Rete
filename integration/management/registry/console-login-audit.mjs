import { actorHash } from './receipts.mjs'
import { fail } from './validation.mjs'

export function createConsoleLoginAudit(db, organizationId) {
  const insert = db.prepare(`
    INSERT INTO console_login_audit (organization_id, actor_hash, action, recorded_at, other_count)
    VALUES (?, ?, ?, ?, ?)
  `)
  const read = db.prepare(`
    SELECT organization_id, actor_hash, action, recorded_at, other_count
    FROM console_login_audit WHERE rowid = ?
  `)
  const totalChanges = db.prepare('SELECT total_changes() AS count')

  return (configured, action, otherCount) => {
    const actor = actorHash(configured)
    const recordedAt = new Date().toISOString()
    const before = totalChanges.get().count
    const inserted = insert.run(organizationId, actor, action, recordedAt, otherCount)
    if (inserted.changes !== 1 || totalChanges.get().count - before !== 1) fail(503, 'unavailable')

    const saved = read.get(inserted.lastInsertRowid)
    if (!saved || saved.organization_id !== organizationId || saved.actor_hash !== actor ||
        saved.action !== action || saved.recorded_at !== recordedAt || saved.other_count !== otherCount) {
      fail(503, 'unavailable')
    }
  }
}
