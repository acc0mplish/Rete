import { monitorSources } from './incident-monitor.mjs'

export function validOutcome(incident, { kind, checkedAt }) {
  const validKind = incident.source === 'device'
    ? kind === 'device-streak'
    : monitorSources.includes(incident.source) && (kind === 'monitor-streak' || kind === 'confirmed')
  return validKind && Number.isSafeInteger(checkedAt) && checkedAt >= 0 &&
    checkedAt <= 8640000000000000 && checkedAt >= incident.openedAt
}

export function createRecoveryProof(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS workflow_recovery (
      organization TEXT NOT NULL, id TEXT NOT NULL,
      kind TEXT NOT NULL CHECK (kind IN ('device-streak', 'monitor-streak', 'confirmed')),
      checkedAt INTEGER NOT NULL CHECK (checkedAt BETWEEN 0 AND 9007199254740991),
      PRIMARY KEY (organization, id),
      FOREIGN KEY (organization, id) REFERENCES workflow_incidents (organization, id) ON DELETE CASCADE
    ) STRICT
  `)
  const find = db.prepare(`
    SELECT kind, checkedAt FROM workflow_recovery
    WHERE organization = ? AND id = ? AND typeof(kind) = 'text'
      AND typeof(checkedAt) = 'integer'
      AND checkedAt BETWEEN 0 AND 8640000000000000
  `)
  const resolve = db.prepare(`
    UPDATE workflow_incidents SET state = 'resolved'
    WHERE organization = ? AND id = ? AND site = ? AND source = ? AND deviceId IS ?
      AND openedAt = ? AND state != 'resolved'
  `)
  const insert = db.prepare('INSERT INTO workflow_recovery VALUES (?, ?, ?, ?)')

  function read(incident) {
    if (incident.state !== 'resolved') return undefined
    const row = find.get(incident.organization, incident.id)
    if (row && validOutcome(incident, row)) return { kind: row.kind, checkedAt: row.checkedAt }
  }

  function finish(incident, monitorBacked, check) {
    const { organization, id, site, source, deviceId, openedAt } = incident
    const kind = monitorBacked ? 'monitor-streak' : source === 'device' ? 'device-streak' : 'confirmed'
    db.exec('BEGIN IMMEDIATE')
    try {
      const outcome = { kind, checkedAt: check() }
      if (!validOutcome(incident, outcome)) throw new Error('incident-unrecovered')
      if (resolve.run(organization, id, site, source, deviceId, openedAt).changes) {
        insert.run(organization, id, kind, outcome.checkedAt)
      }
      db.exec('COMMIT')
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
  }

  return { read, finish }
}
