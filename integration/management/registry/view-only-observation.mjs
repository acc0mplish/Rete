import { isDeepStrictEqual } from 'node:util'
import { fail } from './validation.mjs'

function parseObservation(stored, validate) {
  let observation
  try {
    observation = JSON.parse(stored)
  } catch {
    fail(503, 'unavailable')
  }
  if (!validate(observation)) fail(503, 'unavailable')
  return observation
}

export function createViewOnlyReader(db, validate) {
  let find
  return ids => {
    const observations = new Map()
    if (ids.length === 0) return observations

    find ??= db.prepare(`
      SELECT a.id, CAST(i.sequence AS TEXT) AS savedSequence, i.received_at AS receivedAt,
        CAST(h.sequence AS TEXT) AS latestSequence, h.received_at AS latestAt,
        h.policy_observation AS latestObservation,
        CAST(p.sequence AS TEXT) AS currentSequence, p.observation AS currentObservation
      FROM json_each(?) AS requested
      JOIN assignment AS a ON a.id = requested.value
      JOIN installation AS i ON i.id = a.id AND i.generation = a.generation
      LEFT JOIN report_history AS h ON h.binding = a.binding AND h.sequence = (
        SELECT r.sequence FROM report_history AS r WHERE r.binding = a.binding
        ORDER BY r.sequence DESC LIMIT 1
      )
      LEFT JOIN report_policy_observation AS p ON p.binding = a.binding
      WHERE i.active = 1 AND i.received_at IS NOT NULL
    `)

    for (const row of find.all(JSON.stringify(ids))) {
      if (row.latestSequence === null || row.latestSequence !== row.savedSequence ||
          row.latestAt !== row.receivedAt) fail(503, 'unavailable')
      if (row.currentSequence === null && row.latestObservation === null) continue
      if (row.currentSequence !== row.savedSequence || row.latestObservation === null) {
        fail(503, 'unavailable')
      }

      const current = parseObservation(row.currentObservation, validate)
      const latest = parseObservation(row.latestObservation, validate)
      if (!isDeepStrictEqual(current, latest)) fail(503, 'unavailable')

      const entry = current['session.view-only']
      if (entry) observations.set(row.id, { ...entry, receivedAt: row.receivedAt })
    }
    return observations
  }
}
