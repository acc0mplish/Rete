import { createRelayOwnerAudit } from './relay-owner-audit.mjs'
import { unavailable } from './relay-incident-state.mjs'

const schema = `
  ALTER TABLE relay_incident_binding ADD COLUMN owner_ledger_version INTEGER NOT NULL DEFAULT 1;
  CREATE TABLE relay_owner_state (
    episode_id TEXT PRIMARY KEY,
    organization_id TEXT NOT NULL,
    pool INTEGER NOT NULL,
    generation INTEGER NOT NULL,
    owner_id TEXT,
    owner_hash TEXT,
    CHECK ((owner_id IS NULL) = (owner_hash IS NULL))
  ) STRICT;
  CREATE TABLE relay_owner_read_audit (
    sequence INTEGER PRIMARY KEY,
    organization_id TEXT NOT NULL,
    pool INTEGER NOT NULL,
    actor_hash TEXT NOT NULL,
    recorded_at TEXT NOT NULL,
    revision TEXT NOT NULL,
    assignment_revision TEXT NOT NULL,
    affected INTEGER NOT NULL,
    episode_ids TEXT NOT NULL
  ) STRICT;
  CREATE TABLE relay_owner_change_audit (
    sequence INTEGER PRIMARY KEY,
    organization_id TEXT NOT NULL,
    pool INTEGER NOT NULL,
    actor_hash TEXT NOT NULL,
    recorded_at TEXT NOT NULL,
    revision TEXT NOT NULL,
    before_revision TEXT NOT NULL,
    after_revision TEXT NOT NULL,
    affected INTEGER NOT NULL,
    changed INTEGER NOT NULL,
    before_state TEXT NOT NULL,
    after_state TEXT NOT NULL
  ) STRICT;
  CREATE TABLE relay_owner_anchor (
    singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
    organization_id TEXT NOT NULL,
    manifest TEXT NOT NULL
  ) STRICT;
`

export function createRelayOwnerStore(db) {
  // The caller's transaction also covers the initial anchor and its readback.
  if (!db.isTransaction) unavailable()
  const marker = db.prepare(`
    SELECT 1 FROM pragma_table_info('relay_incident_binding') WHERE name = 'owner_ledger_version' COLLATE NOCASE
  `).get()
  const { tables } = db.prepare(`
    SELECT count(*) AS tables FROM sqlite_schema WHERE type = 'table' AND name COLLATE NOCASE IN (
      'relay_owner_state', 'relay_owner_read_audit', 'relay_owner_change_audit', 'relay_owner_anchor'
    )
  `).get()
  // Only pre-owner stores lack both the binding column and all four tables.
  if (tables !== (marker ? 4 : 0)) unavailable()
  if (!marker) db.exec(schema)

  const audit = createRelayOwnerAudit(db)
  const state = db.prepare('SELECT * FROM relay_owner_state ORDER BY episode_id COLLATE BINARY')
  const rows = db.prepare('SELECT singleton, organization_id, manifest FROM relay_owner_anchor LIMIT 2')
  const insert = db.prepare('INSERT INTO relay_owner_anchor VALUES (1, ?, ?)')
  const update = db.prepare(`
    UPDATE relay_owner_anchor SET manifest = ? WHERE singleton = 1 AND organization_id = ? AND manifest = ?
  `)
  const save = db.prepare(`
    INSERT INTO relay_owner_state VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT (episode_id) DO UPDATE SET
      generation = excluded.generation, owner_id = excluded.owner_id, owner_hash = excluded.owner_hash
    WHERE organization_id = excluded.organization_id AND pool = excluded.pool
  `)
  return {
    introduced: !marker,
    snapshot() {
      return {
        state: new Map(state.all().map(row => [row.episode_id, Object.values(row)])),
        changes: audit.changeRows(),
        reads: audit.readRows(),
      }
    },
    anchor: () => rows.all(),
    initialize(organizationId, manifest) {
      if (insert.run(organizationId, manifest).changes !== 1) unavailable()
    },
    advance(organizationId, before, after) {
      if (update.run(after, organizationId, before).changes !== 1) unavailable()
    },
    save(row) {
      if (save.run(...row).changes !== 1) unavailable()
    },
    recordRead: audit.recordRead,
    recordChange: audit.recordChange,
  }
}
