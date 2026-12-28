import { createDesktopBuildStore } from './desktop-build.mjs'
import { readDesktopBuild, verifyLatestDesktopReport } from './reports.mjs'
import { fail, validateReport } from './validation.mjs'

const changeFields = new Map([
  ['version', 'version'],
  ['profile', 'profile'],
  ['terminal', 'terminalExcluded'],
  ['microphone', 'microphoneExcluded'],
])

function readReport(saved, row) {
  const sequence = Number(row.sequence)
  const time = Date.parse(row.receivedAt)
  if (!Number.isFinite(time) || new Date(time).toISOString() !== row.receivedAt) fail(503, 'unavailable')
  try {
    validateReport({ id: saved.id, generation: saved.generation, sequence, os: row.os, version: row.version })
  } catch (error) {
    if (error.code !== 'invalid-report') throw error
    fail(503, 'unavailable')
  }
  return {
    ...row,
    sequence,
    build: readDesktopBuild(row.desktop_build, row.feature_modules, row),
  }
}

export function createDesktopChanges(db) {
  const desktopBuilds = createDesktopBuildStore(db)
  const history = db.prepare(`
    SELECT h.binding, CAST(h.sequence AS TEXT) AS sequence, h.received_at AS receivedAt,
      h.os, h.version, h.feature_modules, h.desktop_build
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
    const current = desktopBuilds.readBindings(bindings)

    for (const saved of candidates) {
      const [latest, previous] = histories.get(saved.binding).map(row => readReport(saved, row))
      verifyLatestDesktopReport(latest, latest?.build, latest?.desktop_build, {
        ...saved,
        desktopBuild: current.get(saved.binding),
      })
      if (latest && (latest.os !== saved.os || latest.version !== saved.version)) fail(503, 'unavailable')
      const newer = latest?.build
      const older = previous?.build
      const comparable = newer && older && newer.os === older.os
      const field = changeFields.get(condition)
      if (condition === 'incomparable' ? !comparable : comparable && field && newer[field] !== older[field]) {
        matching.set(saved.id, [saved.binding, saved.sequence])
      }
    }
    return matching
  }
}
