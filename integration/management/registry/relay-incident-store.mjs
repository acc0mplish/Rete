import {
  checkedIncidentWriter, createIncidentPoolReader, incidentSnapshot, reconcileIncidentBindings,
} from './relay-incident-binding.mjs'
import { incidentContext, incidentTime, nextIncident, projectIncident, timestamp, unavailable, validPool, verifyIncidentSample } from './relay-incident-state.mjs'

function initialize(db) {
  const legacy = !db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'relay_incident'").get()
  db.exec(`
    CREATE TABLE IF NOT EXISTS relay_incident (
      binding TEXT PRIMARY KEY,
      pool INTEGER NOT NULL CHECK (pool BETWEEN 1 AND 65535),
      sequence INTEGER NOT NULL CHECK (sequence BETWEEN 1 AND 9007199254740991),
      received_at TEXT NOT NULL,
      last_failure_at TEXT NOT NULL,
      control_revision INTEGER NOT NULL CHECK (control_revision BETWEEN 0 AND 9007199254740991),
      outage_generation TEXT NOT NULL,
      state TEXT NOT NULL CHECK (state IN ('failed', 'confirming', 'unknown')),
      first_ok_at TEXT
    ) STRICT;
  `)
  return legacy
}

export function createRelayIncidentStore({ db, devices, outages, transact }) {
  return transact(() => {
    const legacy = initialize(db)
    const hasBindings = db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'relay_incident_binding'").get()
    const writeOne = checkedIncidentWriter(db)
    const { active, episodes } = reconcileIncidentBindings(db, devices, legacy, writeOne)
    const readPool = createIncidentPoolReader(db, devices)
    const findOutage = db.prepare('SELECT active, generation FROM site_review_outage WHERE site = ?')
    const find = db.prepare('SELECT * FROM relay_incident WHERE binding = ?')
    const sample = db.prepare('SELECT * FROM relay_observation WHERE binding = ?')
    const remove = db.prepare('DELETE FROM relay_incident WHERE binding = ?')
    const save = db.prepare(`
      INSERT INTO relay_incident (
        binding, pool, sequence, received_at, last_failure_at,
        control_revision, outage_generation, state, first_ok_at
      ) VALUES (
        :binding, :pool, :sequence, :received_at, :last_failure_at,
        :control_revision, :outage_generation, :state, :first_ok_at
      ) ON CONFLICT(binding) DO UPDATE SET pool = excluded.pool, sequence = excluded.sequence,
        received_at = excluded.received_at, last_failure_at = excluded.last_failure_at,
        control_revision = excluded.control_revision, outage_generation = excluded.outage_generation,
        state = excluded.state, first_ok_at = excluded.first_ok_at
    `)
    const mark = db.prepare(`
      UPDATE relay_incident_binding SET expected_incident = ?
      WHERE binding = ? AND pool = ? AND expected_incident IS ?
    `)
    const context = saved => incidentContext(saved, findOutage.get(saved.site), outages)

    function waiting(saved) {
      const { binding } = saved
      const row = find.get(binding)
      const pool = readPool(saved, row)
      const current = sample.get(binding)
      if (row) verifyIncidentSample(row, current)
      else if (current?.status === 'failed') unavailable()
      return { pool, row, episode: episodes.read(binding, Boolean(row)) }
    }

    function persist(saved, pool, previous, next) {
      const { binding } = saved
      const verifyEpisode = episodes.change(binding, episodes.read(binding, Boolean(previous)), Boolean(next))
      const verify = () => {
        verifyEpisode()
        const actual = find.get(binding)
        if (readPool(saved, actual) !== pool || incidentSnapshot(actual) !== incidentSnapshot(next)) unavailable()
      }
      if (next || previous) {
        if (next) writeOne(save, next)
        else writeOne(remove, binding)
        writeOne(mark, incidentSnapshot(next), binding, pool, incidentSnapshot(previous))
      }
      verify()
      return verify
    }

    if (legacy) {
      for (const saved of active) {
        const row = sample.get(saved.binding)
        if (row?.status !== 'failed') continue
        const pool = row.pool
        if (row.sequence !== saved.sequence || row.received_at !== saved.received_at) unavailable()
        timestamp(row.received_at)
        const { control_revision, outage_generation } = context(saved)
        const next = {
          binding: saved.binding, pool, sequence: row.sequence, received_at: row.received_at,
          last_failure_at: row.received_at, control_revision, outage_generation,
          state: 'failed', first_ok_at: null,
        }
        incidentTime(next, saved, pool)
        // A dropped incident table may only restore the exact failure still expected.
        const expected = hasBindings ? next : null
        if (readPool(saved, expected) !== pool) unavailable()
        persist(saved, pool, expected, next)
      }
    }

    for (const saved of active) {
      const { pool, row } = waiting(saved)
      if (row) incidentTime(row, saved, pool)
    }

    return {
      episode: saved => waiting(saved).episode,
      write(saved, sequence, receivedAt, observation) {
        const { pool, row: previous } = waiting(saved)
        if (observation && (!validPool(pool) || observation.pool !== pool ||
            !['failed', 'ok'].includes(observation.status))) unavailable()
        const next = previous || observation?.status === 'failed'
          ? nextIncident(previous, saved, pool, sequence, receivedAt, observation?.status, context(saved))
          : null
        return persist(saved, pool, previous, next)
      },
      project(saved, nowMs) {
        const { pool, row } = waiting(saved)
        if (!row) return null
        const received = incidentTime(row, saved, pool)
        const state = projectIncident(row, received, nowMs, context(saved))
        return { pool, state, lastFailureAt: row.last_failure_at }
      },
    }
  })
}
