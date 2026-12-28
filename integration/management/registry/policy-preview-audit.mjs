import { actorHash } from './receipts.mjs'
import { fail } from './validation.mjs'

export function reconcilePolicyPreviewAudit(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS policy_preview_audit (
      organization_id TEXT NOT NULL,
      actor_hash TEXT NOT NULL,
      recorded_at TEXT NOT NULL,
      module TEXT NOT NULL,
      target_count INTEGER NOT NULL CHECK (target_count BETWEEN 1 AND 100),
      observation_requested INTEGER NOT NULL CHECK (observation_requested IN (0, 1)),
      observed_count INTEGER NOT NULL CHECK (observed_count BETWEEN 0 AND target_count)
    ) STRICT;
  `)
}

export function createPolicyPreviewAudit(db, organizationId) {
  return (configured, { module, items }, includeObservation) => {
    const actor = actorHash(configured)
    const recordedAt = new Date().toISOString()
    const targetCount = items.length
    const observationRequested = includeObservation === true ? 1 : 0
    const observedCount = items.filter(item => Object.hasOwn(item, 'observation')).length

    try {
      const insert = db.prepare(`
        INSERT INTO policy_preview_audit (
          organization_id, actor_hash, recorded_at, module, target_count, observation_requested, observed_count
        ) VALUES (?, ?, ?, ?, ?, ?, ?)
      `)
      const read = db.prepare('SELECT * FROM policy_preview_audit WHERE rowid = ?')
      const totalChanges = db.prepare('SELECT total_changes() AS count')
      const before = totalChanges.get().count
      const inserted = insert.run(organizationId, actor, recordedAt, module,
        targetCount, observationRequested, observedCount)
      if (inserted.changes !== 1 || totalChanges.get().count - before !== 1) fail(503, 'unavailable')

      const saved = read.get(inserted.lastInsertRowid)
      if (!saved || saved.organization_id !== organizationId || saved.actor_hash !== actor ||
          saved.recorded_at !== recordedAt || saved.module !== module || saved.target_count !== targetCount ||
          saved.observation_requested !== observationRequested || saved.observed_count !== observedCount) {
        fail(503, 'unavailable')
      }
    } catch {
      fail(503, 'unavailable')
    }
  }
}
