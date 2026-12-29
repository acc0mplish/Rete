import { createPreflightStore } from './preflight-store.mjs'
import { readPreflightReport, verifyLatestPreflightReport } from './reports.mjs'
import { fail } from './validation.mjs'

const changeFields = new Map([
  ['space', ['space', 'requiredMiB']],
  ['windows', ['install', 'service', 'tray', 'session']],
  ['macos', ['screen', 'input']],
  ['linux', ['session', 'capturePath', 'capture', 'input']],
])

function matches(condition, latest, previous, current) {
  if (condition === 'restart') {
    return latest?.os === 'macos' &&
      (current?.screen === 'restart-required' || current?.input === 'restart-required')
  }
  const comparable = latest?.preflight && previous?.preflight && latest.os === previous.os &&
    latest.sequence === previous.sequence + 1 && latest.receivedAt >= previous.receivedAt
  if (condition === 'incomparable') return !comparable
  return comparable && (condition === 'space' || latest.os === condition) &&
    changeFields.get(condition)?.some(field => latest.preflight[field] !== previous.preflight[field])
}

export function createPreflightChanges(db) {
  const preflights = createPreflightStore(db)
  const history = db.prepare(`
    SELECT h.binding, CAST(h.sequence AS TEXT) AS sequence, h.received_at AS receivedAt,
      h.os, h.version, h.preflight, h.preflight_origin
    FROM json_each(?) AS target
    JOIN report_history AS h ON h.binding = target.value AND h.sequence IN (
      SELECT r.sequence FROM report_history AS r WHERE r.binding = target.value
      ORDER BY r.sequence DESC LIMIT 2
    )
    ORDER BY h.binding, h.sequence DESC
  `)

  return (candidates, condition) => {
    const matching = new Map()
    if (candidates.length === 0) return matching
    const histories = new Map(candidates.map(saved => [saved.binding, []]))
    const bindings = [...histories.keys()]
    for (const row of history.all(JSON.stringify(bindings))) histories.get(row.binding).push(row)
    const snapshots = preflights.readBindings(bindings)

    for (const saved of candidates) {
      const [latest, previous] = histories.get(saved.binding).map(row => {
        const report = { ...row, sequence: Number(row.sequence) }
        report.preflight = readPreflightReport(row.preflight, row.preflight_origin, report, saved.id, saved.generation)
        return report
      })
      const snapshot = snapshots.get(saved.binding)
      let current
      if (snapshot) {
        const sequence = Number(snapshot.sequence)
        if (sequence !== saved.sequence) fail(503, 'unavailable')
        current = readPreflightReport(snapshot.preflight, 'reported', {
          sequence, receivedAt: saved.received_at, os: saved.os, version: saved.version,
        }, saved.id, saved.generation)
        if (current === null) fail(503, 'unavailable')
      }
      verifyLatestPreflightReport(latest, latest?.preflight, { ...saved, preflight: current })
      if (matches(condition, latest, previous, current)) {
        matching.set(saved.id, [saved.binding, saved.sequence])
      }
    }
    return matching
  }
}
