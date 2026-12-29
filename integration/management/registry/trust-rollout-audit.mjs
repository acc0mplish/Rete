import { actorHash } from './receipts.mjs'
import { unavailable } from './relay-incident-state.mjs'

const maxSafe = 9007199254740991
const columns = [
  'organization_id', 'actor_hash', 'role', 'recorded_at', 'revision', '"offset"', 'returned_count',
]

export function createTrustRolloutAudit(db, organizationId) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS trust_rollout_read_audit (
      organization_id TEXT NOT NULL,
      actor_hash TEXT NOT NULL,
      role TEXT NOT NULL CHECK (role IN ('admin', 'viewer')),
      recorded_at TEXT NOT NULL,
      revision INTEGER CHECK (revision IS NULL OR revision BETWEEN 1 AND ${maxSafe}),
      "offset" INTEGER NOT NULL CHECK ("offset" BETWEEN 0 AND ${maxSafe}),
      returned_count INTEGER NOT NULL CHECK (returned_count BETWEEN 0 AND ${maxSafe})
    ) STRICT;
  `)

  const columnList = columns.join(', ')
  const placeholders = columns.map(() => '?').join(', ')
  const insert = db.prepare(`
    INSERT INTO trust_rollout_read_audit (${columnList}) VALUES (${placeholders})
  `)
  const find = db.prepare(`SELECT ${columnList} FROM trust_rollout_read_audit WHERE rowid = ?`)
  const totalChanges = db.prepare('SELECT total_changes() AS count')
  totalChanges.setReadBigInts(true)

  return (actor, asOf, revision, offset, returnedCount) => {
    if (!actor || typeof actor !== 'object' || (actor.role !== 'admin' && actor.role !== 'viewer') ||
        typeof asOf !== 'string' ||
        (revision !== null && (!Number.isSafeInteger(revision) || revision < 1)) ||
        !Number.isSafeInteger(offset) || offset < 0 || offset > maxSafe ||
        !Number.isSafeInteger(returnedCount) || returnedCount < 0 || returnedCount > maxSafe) {
      unavailable()
    }

    let actorDigest
    try {
      actorDigest = actorHash(actor)
    } catch {
      unavailable()
    }

    const expected = [organizationId, actorDigest, actor.role, asOf, revision, offset, returnedCount]
    try {
      const before = totalChanges.get().count
      const result = insert.run(...expected)
      if (result.changes !== 1 || totalChanges.get().count !== before + 1n) unavailable()
      const saved = find.get(result.lastInsertRowid)
      if (!saved || columns.some((column, index) => {
        const name = column === '"offset"' ? 'offset' : column
        return saved[name] !== expected[index]
      })) unavailable()
    } catch (error) {
      if (error?.status) throw error
      unavailable()
    }
  }
}
