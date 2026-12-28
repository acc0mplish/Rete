import { policyObservationEligible } from './policy-filter.mjs'
import { readPolicyObservation, verifyLatestPolicyReport } from './reports.mjs'
import { fail } from './validation.mjs'

function validReceivedAt(value) {
  const time = Date.parse(value)
  return Number.isFinite(time) && new Date(time).toISOString() === value
}

function classify(saved, module, history, current) {
  const reports = history.map(({ sequence, receivedAt, policy_observation }) => {
    const number = Number(sequence)
    if (!Number.isSafeInteger(number) || number < 1 || !validReceivedAt(receivedAt)) {
      fail(503, 'unavailable')
    }
    return { sequence: number, receivedAt, observation: readPolicyObservation(policy_observation) }
  })
  const [latest, previous] = reports
  let evidence = {}
  if (current) {
    if (current.sequence !== String(saved.sequence)) fail(503, 'unavailable')
    evidence = Object.fromEntries(Object.entries(readPolicyObservation(current.observation)).map(
      ([id, observation]) => [id, { ...observation, receivedAt: saved.received_at }],
    ))
  }
  verifyLatestPolicyReport(latest, latest?.observation, { saved, evidence })

  const newer = latest.observation?.[module]
  const older = previous?.observation?.[module]
  if (!newer || !older || latest.sequence !== previous.sequence + 1 ||
      latest.receivedAt < previous.receivedAt) return 'incomparable'
  if (newer.version < older.version) return 'lower'
  if (newer.version === older.version && newer.effective !== older.effective) return 'changed'
  return null
}

export function createPolicyChanges(db, outages) {
  const history = db.prepare(`
    SELECT h.binding, CAST(h.sequence AS TEXT) AS sequence, h.received_at AS receivedAt, h.policy_observation
    FROM json_each(?) AS target
    JOIN report_history AS h ON h.binding = target.value AND h.sequence IN (
      SELECT r.sequence FROM report_history AS r WHERE r.binding = target.value
      ORDER BY r.sequence DESC LIMIT 2
    )
    ORDER BY h.binding, h.sequence DESC
  `)
  const current = db.prepare(`
    SELECT p.binding, CAST(p.sequence AS TEXT) AS sequence, p.observation
    FROM json_each(?) AS target
    JOIN report_policy_observation AS p ON p.binding = target.value
  `)

  return (candidates, module, condition, asOf) => {
    const eligible = candidates.filter(saved => validReceivedAt(saved.received_at) &&
      saved.received_at <= asOf && policyObservationEligible(saved, asOf, outages))
    const histories = new Map(eligible.map(saved => [saved.binding, []]))
    const bindings = JSON.stringify([...histories.keys()])
    const currentByBinding = new Map()
    if (eligible.length > 0) {
      for (const row of history.all(bindings)) histories.get(row.binding).push(row)
      for (const row of current.all(bindings)) currentByBinding.set(row.binding, row)
    }
    const matching = new Map()
    for (const saved of candidates) {
      const pair = histories.get(saved.binding)
      const result = pair ? classify(saved, module, pair, currentByBinding.get(saved.binding)) : 'incomparable'
      if (result === condition) matching.set(saved.id, [saved.binding, saved.sequence])
    }
    return matching
  }
}
