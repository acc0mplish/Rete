import { fail } from './validation.mjs'

export function currentRelayDevice(devices, saved) {
  const device = devices.get(saved.id)
  return device?.site === saved.site && device?.generation === saved.generation &&
    device?.fingerprint === saved.fingerprint ? device : undefined
}

export function createRelayAlertStore(db, devices, transact) {
  transact(() => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS relay_observation (
        binding TEXT PRIMARY KEY,
        sequence INTEGER NOT NULL CHECK (sequence BETWEEN 1 AND 9007199254740991),
        received_at TEXT NOT NULL,
        pool INTEGER NOT NULL CHECK (pool BETWEEN 1 AND 65535),
        status TEXT NOT NULL CHECK (status IN ('failed', 'ok'))
      ) STRICT;
      CREATE TABLE IF NOT EXISTS relay_alert_read_audit (
        actor_hash TEXT NOT NULL,
        organization_id TEXT NOT NULL,
        recorded_at TEXT NOT NULL,
        returned_count INTEGER NOT NULL CHECK (returned_count BETWEEN 0 AND 9007199254740991)
      ) STRICT;
      CREATE TRIGGER IF NOT EXISTS relay_observation_assignment_delete
      AFTER DELETE ON assignment BEGIN
        DELETE FROM relay_observation WHERE binding = OLD.binding;
        SELECT RAISE(ABORT, 'relay observation cleanup failed')
          WHERE EXISTS (SELECT 1 FROM relay_observation WHERE binding = OLD.binding);
      END;
      CREATE TRIGGER IF NOT EXISTS relay_observation_assignment_rebind
      AFTER UPDATE OF binding, id, site, generation ON assignment
      WHEN OLD.binding <> NEW.binding OR OLD.id <> NEW.id OR
        OLD.site <> NEW.site OR OLD.generation <> NEW.generation BEGIN
        DELETE FROM relay_observation WHERE binding = OLD.binding;
        SELECT RAISE(ABORT, 'relay observation cleanup failed')
          WHERE EXISTS (SELECT 1 FROM relay_observation WHERE binding = OLD.binding);
      END;
    `)
    const rows = db.prepare(`
      SELECT o.binding, o.pool, a.id, a.site, i.generation, i.fingerprint
      FROM relay_observation AS o
      LEFT JOIN assignment AS a ON a.binding = o.binding
      LEFT JOIN installation AS i ON i.id = a.id AND i.generation = a.generation
        AND i.active = 1 AND i.sequence = o.sequence AND i.received_at = o.received_at
    `)
    const remove = db.prepare('DELETE FROM relay_observation WHERE binding = ?')
    for (const row of rows.all()) {
      if (currentRelayDevice(devices, row)?.relayPool === row.pool) continue
      if (remove.run(row.binding).changes !== 1) fail(503, 'unavailable')
    }
    for (const row of rows.all()) {
      if (currentRelayDevice(devices, row)?.relayPool !== row.pool) fail(503, 'unavailable')
    }
  })

  return {
    find: db.prepare('SELECT sequence, received_at, pool, status FROM relay_observation WHERE binding = ?'),
    remove: db.prepare('DELETE FROM relay_observation WHERE binding = ?'),
    save: db.prepare(`
      INSERT INTO relay_observation (binding, sequence, received_at, pool, status) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(binding) DO UPDATE SET sequence = excluded.sequence, received_at = excluded.received_at,
        pool = excluded.pool, status = excluded.status
    `),
  }
}

export function createRelayReadAudit(db, organizationId) {
  const insert = db.prepare(`
    INSERT INTO relay_alert_read_audit (actor_hash, organization_id, recorded_at, returned_count)
    VALUES (?, ?, ?, ?)
  `)
  const find = db.prepare('SELECT * FROM relay_alert_read_audit WHERE rowid = ?')
  return (actor, asOf, count) => {
    const result = insert.run(actor, organizationId, asOf, count)
    if (result.changes !== 1) fail(503, 'unavailable')
    const row = find.get(result.lastInsertRowid)
    if (row?.actor_hash !== actor || row.organization_id !== organizationId ||
        row.recorded_at !== asOf || row.returned_count !== count) fail(503, 'unavailable')
  }
}
