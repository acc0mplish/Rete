import { createDesktopBuildStore } from './desktop-build.mjs'
import { readDesktopBuild, verifyLatestDesktopReport } from './reports.mjs'
import { fail, validateReport } from './validation.mjs'

const unavailable = () => fail(503, 'unavailable')

function verifyReport(saved, latest) {
  const { sequence, received_at: receivedAt } = saved
  if (!Number.isSafeInteger(sequence) || sequence < 0) unavailable()
  if (receivedAt !== null) {
    const time = Date.parse(receivedAt)
    if (receivedAt.length !== 24 || !Number.isFinite(time) ||
        new Date(time).toISOString() !== receivedAt) unavailable()
  }
  if (!latest) return
  if (latest.os !== saved.os || latest.version !== saved.version) unavailable()
  try {
    validateReport({
      id: saved.id, generation: saved.generation, sequence: latest.sequence,
      os: latest.os, version: latest.version,
    })
  } catch (error) {
    if (error.code !== 'invalid-report') throw error
    unavailable()
  }
}

export function createBatchBuilds(db) {
  const desktopBuilds = createDesktopBuildStore(db)
  const latestReport = db.prepare(`
    SELECT h.binding, CAST(h.sequence AS TEXT) AS sequence, h.received_at AS receivedAt,
      h.os, h.version, h.feature_modules, h.desktop_build
    FROM json_each(?) AS target
    JOIN report_history AS h ON h.binding = target.value AND h.sequence = (
      SELECT r.sequence FROM report_history AS r WHERE r.binding = target.value
      ORDER BY r.sequence DESC LIMIT 1
    )
  `)

  return savedTargets => {
    const bindings = savedTargets.map(saved => saved.binding)
    const histories = new Map(latestReport.all(JSON.stringify(bindings)).map(row =>
      [row.binding, { ...row, sequence: Number(row.sequence) }]))
    const current = desktopBuilds.readBindings(bindings)
    return savedTargets.map(saved => {
      const latest = histories.get(saved.binding)
      const desktopBuild = current.get(saved.binding)
      verifyReport(saved, latest)
      const build = latest && readDesktopBuild(latest.desktop_build, latest.feature_modules, latest)
      verifyLatestDesktopReport(latest, build, latest?.desktop_build, { ...saved, desktopBuild })
      return { id: saved.id, build: desktopBuild ?? null }
    })
  }
}
