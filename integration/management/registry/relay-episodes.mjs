import { randomUUID } from 'node:crypto'
import { isOperationId } from './receipts.mjs'
import { unavailable } from './relay-incident-state.mjs'

export function createRelayEpisodes(db, write) {
  const introduced = db.prepare("SELECT 1 FROM pragma_table_info('relay_incident_binding') WHERE name = 'episode_id'").get()
  // All four tables and the binding column ship in one transaction. Check before any backfill.
  const { tables } = db.prepare(`
    SELECT count(*) AS tables FROM sqlite_schema WHERE type = 'table' AND name COLLATE NOCASE IN (
      'relay_episode', 'relay_notice_read_audit', 'relay_notice_ack', 'relay_notice_ack_audit'
    )
  `).get()
  if (tables !== (introduced ? 4 : 0)) unavailable()
  if (!introduced) {
    db.exec(`
      ALTER TABLE relay_incident_binding ADD COLUMN episode_id TEXT;
      CREATE TABLE relay_episode (binding TEXT PRIMARY KEY, episode_id TEXT NOT NULL UNIQUE) STRICT;
    `)
  }
  const bindingRow = db.prepare('SELECT episode_id FROM relay_incident_binding WHERE binding = ?')
  const episodeRow = db.prepare('SELECT episode_id FROM relay_episode WHERE binding = ?')
  const insert = db.prepare('INSERT INTO relay_episode (binding, episode_id) VALUES (?, ?)')
  const remove = db.prepare('DELETE FROM relay_episode WHERE binding = ?')
  const mark = db.prepare('UPDATE relay_incident_binding SET episode_id = ? WHERE binding = ? AND episode_id IS ?')

  function read(binding, waiting) {
    const expected = bindingRow.get(binding)?.episode_id ?? null
    const actual = episodeRow.get(binding)?.episode_id ?? null
    if (actual !== expected || (waiting ? !isOperationId(actual) : actual !== null)) unavailable()
    return actual
  }

  function change(binding, previous, waiting) {
    const next = waiting ? previous ?? randomUUID() : null
    if (next !== previous) {
      if (next) write(insert, binding, next)
      else write(remove, binding)
      write(mark, next, binding, previous)
    }
    const verify = () => {
      if (read(binding, waiting) !== next) unavailable()
    }
    verify()
    return verify
  }

  if (!introduced) {
    for (const { binding } of db.prepare(
      'SELECT binding FROM relay_incident_binding WHERE expected_incident IS NOT NULL',
    ).all()) change(binding, null, true)
  }

  const orphan = db.prepare(`
    SELECT 1 FROM relay_episode AS e LEFT JOIN relay_incident_binding AS b USING (binding)
    WHERE b.binding IS NULL LIMIT 1
  `)
  if (orphan.get()) unavailable()

  return { read, change }
}
