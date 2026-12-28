import { iso } from './enrollment-code-status.mjs'
import { fail } from './validation.mjs'

export function createCodeWrites(db) {
  const totalChanges = db.prepare('SELECT total_changes() AS count')
  const insertAudit = db.prepare(`
    INSERT INTO enrollment_code_audit (organization_id, site_id, id, actor_hash, result, recorded_at)
    VALUES (?, ?, ?, ?, ?, ?)
  `)
  const readAudit = db.prepare(`
    SELECT organization_id, site_id, id, actor_hash, result, recorded_at
    FROM enrollment_code_audit WHERE rowid = ?
  `)

  function writeOne(statement, ...params) {
    const before = totalChanges.get().count
    const written = statement.run(...params)
    const after = totalChanges.get().count
    if ((written.changes !== 1 && written.changes !== 1n) || after - before !== 1) fail(503, 'unavailable')
    return written
  }

  function record(result, now, review = null, actor = null) {
    const organizationId = review?.organizationId ?? null
    const siteId = review?.siteId ?? null
    const id = review?.id ?? null
    const recordedAt = iso(now)
    const written = writeOne(insertAudit, organizationId, siteId, id, actor, result, recordedAt)
    const saved = readAudit.get(written.lastInsertRowid)
    if (!saved || saved.organization_id !== organizationId || saved.site_id !== siteId ||
        saved.id !== id || saved.actor_hash !== actor || saved.result !== result || saved.recorded_at !== recordedAt) {
      fail(503, 'unavailable')
    }
    return written
  }

  return { record, writeOne }
}
