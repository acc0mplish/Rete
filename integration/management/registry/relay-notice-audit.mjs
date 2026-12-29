import { unavailable } from './relay-incident-state.mjs'

export function createRelayNoticeAudit(db, organizationId) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS relay_notice_read_audit (
      organization_id TEXT NOT NULL,
      actor_hash TEXT NOT NULL,
      recorded_at TEXT NOT NULL,
      returned_count INTEGER NOT NULL CHECK (returned_count BETWEEN 0 AND 9007199254740991)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS relay_notice_ack (
      episode_id TEXT NOT NULL,
      actor_hash TEXT NOT NULL,
      organization_id TEXT NOT NULL,
      pool INTEGER NOT NULL CHECK (pool BETWEEN 1 AND 65535),
      revision TEXT NOT NULL,
      recorded_at TEXT NOT NULL,
      PRIMARY KEY (actor_hash, episode_id)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS relay_notice_ack_audit (
      organization_id TEXT NOT NULL,
      actor_hash TEXT NOT NULL,
      pool INTEGER NOT NULL CHECK (pool BETWEEN 1 AND 65535),
      revision TEXT NOT NULL,
      recorded_at TEXT NOT NULL,
      ack_count INTEGER NOT NULL CHECK (ack_count BETWEEN 1 AND 9007199254740991),
      episode_ids TEXT NOT NULL
    ) STRICT;
  `)
  function auditedInsert(table, columns) {
    const insert = db.prepare(`
      INSERT INTO ${table} (${columns.join(', ')})
      VALUES (${columns.map(() => '?').join(', ')})
    `)
    const find = db.prepare(`SELECT * FROM ${table} WHERE rowid = ?`)
    const changes = db.prepare('SELECT total_changes() AS count')
    changes.setReadBigInts(true)
    return (...values) => {
      const before = changes.get().count
      const result = insert.run(organizationId, ...values)
      if (result.changes !== 1 || changes.get().count !== before + 1n) unavailable()
      const row = find.get(result.lastInsertRowid)
      if (!row || row.organization_id !== organizationId ||
          columns.slice(1).some((column, index) => row[column] !== values[index])) unavailable()
    }
  }
  return {
    read: auditedInsert('relay_notice_read_audit', ['organization_id', 'actor_hash', 'recorded_at', 'returned_count']),
    ack: auditedInsert('relay_notice_ack', [
      'organization_id', 'actor_hash', 'pool', 'revision', 'recorded_at', 'episode_id',
    ]),
    confirmation: auditedInsert('relay_notice_ack_audit', [
      'organization_id', 'actor_hash', 'pool', 'revision', 'recorded_at', 'ack_count', 'episode_ids',
    ]),
  }
}
