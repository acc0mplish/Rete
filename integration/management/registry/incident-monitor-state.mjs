import { randomUUID } from 'node:crypto'
import { heartbeatSources, monitorSources, observationMaxAge } from './incident-monitor.mjs'

export function createMonitorState(db, insert, find) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS workflow_monitor (
      organization TEXT NOT NULL, site TEXT NOT NULL, source TEXT NOT NULL,
      generation INTEGER NOT NULL, at INTEGER NOT NULL, health TEXT NOT NULL,
      streak INTEGER NOT NULL, incidentId TEXT, evidenceAt INTEGER, continuity TEXT NOT NULL,
      priorEvidenceAt INTEGER, PRIMARY KEY (organization, site, source)
    );
  `)
  if (!db.prepare('PRAGMA table_info(workflow_monitor)').all().some(row => row.name === 'priorEvidenceAt')) {
    db.exec('ALTER TABLE workflow_monitor ADD COLUMN priorEvidenceAt INTEGER')
  }
  const get = db.prepare(`
    SELECT * FROM workflow_monitor WHERE organization = ? AND site = ? AND source = ?
  `)
  const put = db.prepare(`
    INSERT INTO workflow_monitor VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (organization, site, source) DO UPDATE SET
      generation = excluded.generation, at = excluded.at, health = excluded.health,
      streak = excluded.streak, incidentId = excluded.incidentId, evidenceAt = excluded.evidenceAt,
      continuity = excluded.continuity, priorEvidenceAt = excluded.priorEvidenceAt
  `)
  const fresh = (observedAt, now) => observedAt != null && observedAt <= now && now - observedAt <= observationMaxAge

  function record({ organization, site }, { generation, at, available, observed, heartbeatAt, continuity }, now) {
    if (!fresh(at, now)) return null
    db.exec('BEGIN IMMEDIATE')
    try {
      const prior = get.get(organization, site, 'api')
      if (prior && (at <= prior.at || generation < prior.generation)) {
        db.exec('COMMIT')
        return null
      }
      const result = {}
      for (const source of monitorSources) {
        const previous = get.get(organization, site, source)
        const health = available ? observed[source] : 'unknown'
        let id = previous?.incidentId ?? null
        if (id && find.get(organization, id)?.state === 'resolved') id = null
        if (!id && health === 'down') {
          id = randomUUID()
          insert.run(organization, id, site, source, null, at)
        }
        const evidenceAt = health === 'healthy' ? heartbeatAt[source] ?? at : null
        const cutoff = heartbeatSources.includes(source) ? now : at
        const eligible = id && fresh(evidenceAt, now) && evidenceAt >= find.get(organization, id).openedAt
        let priorEvidenceAt = null
        if (eligible && previous?.incidentId === id && previous.continuity === continuity &&
            previous.streak > 0 && fresh(previous.evidenceAt, cutoff)) {
          if (evidenceAt > previous.evidenceAt) priorEvidenceAt = previous.evidenceAt
          else if (evidenceAt === previous.evidenceAt) priorEvidenceAt = previous.priorEvidenceAt
        }
        const streak = !eligible ? 0 : fresh(priorEvidenceAt, cutoff) ? 2 : 1
        put.run(organization, site, source, generation, at, health, streak, id, evidenceAt, continuity,
          priorEvidenceAt)
        result[source] = { health, id }
      }
      db.exec('COMMIT')
      return result
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
  }

  function evidence(incident, at) {
    const row = get.get(incident.organization, incident.site, incident.source)
    if (row?.incidentId !== incident.id) return null
    const current = fresh(row.at, at)
    const recovered = current && row.health === 'healthy' && row.streak >= 2 &&
      (!heartbeatSources.includes(incident.source) || fresh(row.priorEvidenceAt, at)) &&
      fresh(row.evidenceAt, at)
    return {
      at: row.at,
      generation: row.generation,
      continuity: row.continuity,
      dispatch: current && row.health !== 'unknown' && !recovered,
      recovered,
    }
  }

  return { record, evidence }
}
