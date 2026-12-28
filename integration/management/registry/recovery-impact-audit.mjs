import { actorHash } from './receipts.mjs'
import { fail } from './validation.mjs'

export function reconcileRecoveryImpactAudit(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS group_recovery_impact_audit (
      organization_id TEXT NOT NULL,
      actor_hash TEXT NOT NULL,
      site_id TEXT NOT NULL,
      group_id TEXT,
      recorded_at TEXT NOT NULL,
      returned_count INTEGER NOT NULL CHECK (returned_count >= 0),
      collection_blocked INTEGER NOT NULL CHECK (collection_blocked IN (0, 1))
    ) STRICT;
  `)
}

export function createRecoveryImpactAudit(db, organizationId) {
  const insert = db.prepare(`
    INSERT INTO group_recovery_impact_audit (
      organization_id, actor_hash, site_id, group_id, recorded_at, returned_count, collection_blocked
    ) VALUES (?, ?, ?, ?, ?, ?, ?)
  `)
  const read = db.prepare('SELECT * FROM group_recovery_impact_audit WHERE rowid = ?')
  const totalChanges = db.prepare('SELECT total_changes() AS count')

  return (configured, page) => {
    const { siteId, groupId, asOf, items, impact } = page
    const actor = actorHash(configured)
    const returnedCount = items.length
    const collectionBlocked = impact === null ? 1 : 0
    const before = totalChanges.get().count
    const inserted = insert.run(organizationId, actor, siteId, groupId, asOf, returnedCount, collectionBlocked)
    if (inserted.changes !== 1 || totalChanges.get().count - before !== 1) fail(503, 'unavailable')

    const saved = read.get(inserted.lastInsertRowid)
    if (!saved || saved.organization_id !== organizationId || saved.actor_hash !== actor ||
        saved.site_id !== siteId || saved.group_id !== groupId || saved.recorded_at !== asOf ||
        saved.returned_count !== returnedCount || saved.collection_blocked !== collectionBlocked) {
      fail(503, 'unavailable')
    }
  }
}
