import { currentRelayDevice } from './relay-alert-store.mjs'
import { createRelayEpisodes } from './relay-episodes.mjs'
import { isOperationId } from './receipts.mjs'
import { unavailable, validPool } from './relay-incident-state.mjs'

export function incidentSnapshot(row) {
  return row ? JSON.stringify([
    row.binding, row.pool, row.sequence, row.received_at, row.last_failure_at,
    row.control_revision, row.outage_generation, row.state, row.first_ok_at,
  ]) : null
}

export function checkedIncidentWriter(db) {
  const changes = db.prepare('SELECT total_changes() AS count')
  changes.setReadBigInts(true)
  return (statement, ...args) => {
    const before = changes.get().count
    if (statement.run(...args).changes !== 1 || changes.get().count !== before + 1n) unavailable()
  }
}

export function reconcileIncidentBindings(db, devices, legacy, write) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS relay_incident_binding (
      binding TEXT PRIMARY KEY,
      pool INTEGER NOT NULL CHECK (pool BETWEEN 1 AND 65535),
      expected_incident TEXT
    ) STRICT;
  `)
  const episodes = createRelayEpisodes(db, write)
  const active = db.prepare(`
    SELECT a.binding, a.site, i.id, i.generation, i.fingerprint, i.sequence, i.received_at,
      c.suspended AS report_suspended, c.revision AS report_control_revision
    FROM assignment AS a
    JOIN installation AS i ON i.id = a.id AND i.generation = a.generation AND i.active = 1
    LEFT JOIN report_control AS c ON c.id = i.id AND c.generation = i.generation
  `).all()
  const expected = new Map()
  for (const saved of active) {
    const pool = configuredPool(devices, saved)
    if (pool !== undefined) expected.set(saved.binding, pool)
  }
  const list = db.prepare('SELECT binding, pool, expected_incident FROM relay_incident_binding')
  const removePool = db.prepare('DELETE FROM relay_incident_binding WHERE binding = ?')
  const removeIncident = db.prepare('DELETE FROM relay_incident WHERE binding = ?')
  const findIncident = db.prepare('SELECT * FROM relay_incident WHERE binding = ?')
  const addPool = db.prepare('INSERT INTO relay_incident_binding (binding, pool) VALUES (?, ?)')
  const orphan = db.prepare(`
    SELECT 1 FROM relay_incident AS i LEFT JOIN relay_incident_binding AS b USING (binding)
    WHERE b.binding IS NULL
  `)
  if (orphan.get()) unavailable()
  const pending = new Map(expected)
  for (const { binding, pool, expected_incident } of list.all()) {
    if (!isOperationId(binding)) unavailable()
    const row = findIncident.get(binding)
    if ((row && row.pool !== pool) || (!legacy && incidentSnapshot(row) !== expected_incident)) unavailable()
    const episode = episodes.read(binding, expected_incident !== null)
    if (expected.get(binding) !== pool) {
      episodes.change(binding, episode, false)
      if (row) write(removeIncident, binding)
      write(removePool, binding)
      if (findIncident.get(binding)) unavailable()
    } else {
      pending.delete(binding)
    }
  }
  for (const [binding, pool] of pending) write(addPool, binding, pool)
  for (const { binding, pool, expected_incident } of list.all()) {
    if (expected.get(binding) !== pool || (pending.has(binding) && expected_incident !== null)) unavailable()
    expected.delete(binding)
  }
  if (expected.size || orphan.get()) unavailable()
  return { active, episodes }
}

function configuredPool(devices, saved) {
  const pool = currentRelayDevice(devices, saved)?.relayPool
  if (pool !== undefined && (!isOperationId(saved.binding) || !validPool(pool))) unavailable()
  return pool
}

export function createIncidentPoolReader(db, devices) {
  const find = db.prepare('SELECT pool, expected_incident FROM relay_incident_binding WHERE binding = ?')
  return (saved, row) => {
    const pool = configuredPool(devices, saved)
    const stored = find.get(saved.binding)
    if ((stored || row) && !isOperationId(saved.binding)) unavailable()
    if (stored?.pool !== pool || (stored?.expected_incident ?? null) !== incidentSnapshot(row)) unavailable()
    return pool
  }
}
