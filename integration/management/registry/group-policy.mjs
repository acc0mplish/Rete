import { readPolicyObservation, verifyLatestPolicyReport } from './reports.mjs'
import { fail } from './validation.mjs'

const modules = { terminal: 'terminal', clipboard: 'clipboard.text-image' }

export function groupPolicyCounts(total) {
  return Object.fromEntries(Object.keys(modules).map(key => [key, { same: 0, different: 0, unknown: total }]))
}

export function addGroupPolicyCounts(counts, observation) {
  for (const [key, module] of Object.entries(modules)) {
    const entry = observation?.[module]
    if (!entry) continue
    counts[key].unknown--
    counts[key][entry.local === entry.effective ? 'same' : 'different']++
  }
}

export function createGroupPolicyReader(db) {
  const find = db.prepare(`
    SELECT a.id, CAST(i.sequence AS TEXT) AS savedSequence, i.received_at AS savedAt,
      CAST(h.sequence AS TEXT) AS latestSequence, h.received_at AS latestAt, h.policy_observation,
      CAST(p.sequence AS TEXT) AS currentSequence, p.observation AS currentObservation
    FROM json_each(?) AS target
    JOIN assignment AS a ON a.id = target.value
    JOIN installation AS i ON i.id = a.id AND i.generation = a.generation AND i.active = 1
    LEFT JOIN report_history AS h ON h.binding = a.binding AND h.sequence = (
      SELECT r.sequence FROM report_history AS r WHERE r.binding = a.binding
      ORDER BY r.sequence DESC LIMIT 1
    )
    LEFT JOIN report_policy_observation AS p ON p.binding = a.binding
  `)

  return ids => {
    const observations = new Map()
    if (ids.length === 0) return observations
    for (const row of find.all(JSON.stringify(ids))) {
      const sequence = Number(row.savedSequence)
      const time = Date.parse(row.savedAt)
      if (!Number.isSafeInteger(sequence) || sequence < 1 || !Number.isFinite(time) ||
          new Date(time).toISOString() !== row.savedAt || row.latestSequence === null) fail(503, 'unavailable')

      const observation = readPolicyObservation(row.policy_observation)
      let evidence = {}
      if (row.currentSequence !== null) {
        if (row.currentSequence !== row.savedSequence || row.currentObservation === null) fail(503, 'unavailable')
        evidence = Object.fromEntries(Object.entries(readPolicyObservation(row.currentObservation)).map(
          ([module, entry]) => [module, { ...entry, receivedAt: row.savedAt }],
        ))
      }
      verifyLatestPolicyReport(
        { sequence: Number(row.latestSequence), receivedAt: row.latestAt },
        observation,
        { saved: { sequence, received_at: row.savedAt }, evidence },
      )
      observations.set(row.id, observation)
    }
    return observations
  }
}
