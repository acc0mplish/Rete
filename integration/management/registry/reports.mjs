import { validFeatureQuery } from './features.mjs'
import { validPolicyObservation } from './policy-observation.mjs'
import { validPreflight } from './preflight.mjs'
import { reconcileReportWatch } from './report-watch.mjs'
import { requireReportWrite } from './report-write.mjs'
import { fail, validDesktopBuild, validateReport } from './validation.mjs'
import { createWatchEvidenceRestorer, reconcileWatchEvidence } from './watch-evidence.mjs'

const historyLimit = 20
const policyModules = ['terminal', 'clipboard.text-image']

export function readPolicyObservation(stored) {
  if (stored === null) return null
  let observation
  try {
    observation = JSON.parse(stored)
  } catch {
    fail(503, 'unavailable')
  }
  if (!validPolicyObservation(observation)) fail(503, 'unavailable')
  return observation
}

export function verifyLatestPolicyReport(latest, observation, { saved, evidence }) {
  if (!latest || latest.sequence !== saved.sequence || latest.receivedAt !== saved.received_at) {
    fail(503, 'unavailable')
  }
  if (observation === null) return
  for (const module of policyModules) {
    const reported = observation[module]
    const current = evidence[module]
    if (Boolean(reported) !== Boolean(current) || reported && (
      reported.version !== current.version || reported.local !== current.local ||
      reported.effective !== current.effective || current.receivedAt !== latest.receivedAt
    )) fail(503, 'unavailable')
  }
}

function readFeatureModules(stored) {
  if (stored === null) return undefined
  let modules
  try {
    modules = JSON.parse(stored)
  } catch {
    return undefined
  }
  if (modules === null || typeof modules !== 'object' || Array.isArray(modules)) return undefined
  const entries = Object.entries(modules).filter(([id, status]) =>
    typeof status === 'string' && status !== 'unknown' && validFeatureQuery(id, status))
  return entries.length ? Object.fromEntries(entries) : undefined
}

export function readDesktopBuild(stored, featureModules, report) {
  if (stored === null) return null
  let build
  try {
    build = JSON.parse(stored)
  } catch {
    fail(503, 'unavailable')
  }
  if (build !== null && (
    featureModules !== null || !validDesktopBuild(build) ||
    build.os !== report.os || build.version !== report.version
  )) fail(503, 'unavailable')
  return build
}

export function verifyLatestDesktopReport(latest, build, stored, { sequence, received_at, desktopBuild }) {
  // A site move clears observations but preserves the sequence to reject replays.
  if (received_at === null && sequence >= 0 && !latest && desktopBuild == null) return
  if (!latest || latest.sequence !== sequence || sequence <= 0 || latest.receivedAt !== received_at) {
    fail(503, 'unavailable')
  }
  if (stored === null) return
  if (desktopBuild == null && build === null) return
  const { receivedAt, ...current } = desktopBuild ?? {}
  if (build === null || !validDesktopBuild(current) ||
      Object.keys(build).some(key => build[key] !== current[key])) {
    fail(503, 'unavailable')
  }
}

export function readPreflightReport(stored, origin, { sequence, receivedAt, os, version }, id, generation) {
  try {
    validateReport({ id, generation, sequence, os, version })
  } catch (error) {
    if (error.code !== 'invalid-report') throw error
    fail(503, 'unavailable')
  }
  const time = Date.parse(receivedAt)
  if (typeof receivedAt !== 'string' || receivedAt.length !== 24 ||
      !Number.isFinite(time) || new Date(time).toISOString() !== receivedAt) {
    fail(503, 'unavailable')
  }
  if (origin === 'legacy' || origin === 'restored') {
    if (stored !== null) fail(503, 'unavailable')
    return null
  }
  if (origin !== 'reported' || typeof stored !== 'string') fail(503, 'unavailable')
  let preflight
  try {
    preflight = JSON.parse(stored)
  } catch {
    fail(503, 'unavailable')
  }
  if (preflight === null) return null
  if (!validPreflight(os, preflight)) fail(503, 'unavailable')
  return { ...preflight, receivedAt }
}

export function verifyLatestPreflightReport(latest, preflight, { sequence, received_at, os, version, preflight: current }) {
  if (received_at === null && Number.isSafeInteger(sequence) && sequence >= 0 &&
      os === null && version === null && !latest && current == null) return
  if (!latest || latest.sequence !== sequence || latest.receivedAt !== received_at ||
      latest.os !== os || latest.version !== version ||
      latest.preflight_origin === 'restored') fail(503, 'unavailable')
  if (current != null) {
    const { receivedAt, ...value } = current
    if (receivedAt !== latest.receivedAt || !validPreflight(latest.os, value)) fail(503, 'unavailable')
  }
  if (latest.preflight_origin === 'legacy') {
    if (current != null && Object.hasOwn(current, 'capturePath')) fail(503, 'unavailable')
    return
  }
  const keys = preflight === null ? [] : Object.keys(preflight)
  if (preflight === null ? current != null :
    current == null || Object.keys(current).length !== keys.length ||
      keys.some(key => !Object.hasOwn(current, key) || preflight[key] !== current[key])) {
    fail(503, 'unavailable')
  }
}

function createHistoryWriter(db, beforePrune) {
  const insert = db.prepare(`
    INSERT INTO report_history (
      binding, sequence, received_at, os, version, feature_modules, policy_observation, desktop_build,
      preflight, preflight_origin
    )
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `)
  const prune = db.prepare(`
    DELETE FROM report_history
    WHERE binding = ? AND sequence < (
      SELECT sequence FROM report_history WHERE binding = ?
      ORDER BY sequence DESC LIMIT 1 OFFSET ?
    )
  `)
  const overflow = db.prepare('SELECT 1 FROM report_history WHERE binding = ? LIMIT 1 OFFSET ?')
  return (binding, sequence, receivedAt, os, version, modules, observation, storedDesktopBuild = null,
    storedPreflight = null, preflightOrigin = 'restored') => {
    const featureModules = modules === undefined ? null : JSON.stringify(modules)
    const policyObservation = observation === undefined ? null : JSON.stringify(observation)
    requireReportWrite(insert.run(
      binding, sequence, receivedAt, os, version, featureModules, policyObservation, storedDesktopBuild,
      storedPreflight, preflightOrigin,
    ))
    if (beforePrune) beforePrune(binding)
    prune.run(binding, binding, historyLimit - 1)
    if (overflow.get(binding, historyLimit)) throw new Error('Report history limit exceeded')
  }
}

export function reconcileReportHistory(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS report_history (
      binding TEXT NOT NULL,
      sequence INTEGER NOT NULL,
      received_at TEXT NOT NULL,
      os TEXT NOT NULL,
      version TEXT NOT NULL,
      feature_modules TEXT,
      policy_observation TEXT,
      desktop_build TEXT,
      PRIMARY KEY (binding, sequence)
    ) STRICT;
    CREATE TRIGGER IF NOT EXISTS report_history_rebind
    AFTER UPDATE OF binding, site, generation ON assignment
    WHEN OLD.binding <> NEW.binding OR OLD.site <> NEW.site OR OLD.generation <> NEW.generation
    BEGIN
      DELETE FROM report_history WHERE binding IN (OLD.binding, NEW.binding);
    END;
    CREATE TRIGGER IF NOT EXISTS report_history_delete
    AFTER DELETE ON assignment
    BEGIN
      DELETE FROM report_history WHERE binding = OLD.binding;
    END;
  `)
  const columns = new Set(db.prepare('PRAGMA table_info(report_history)').all().map(column => column.name))
  if (!columns.has('feature_modules')) {
    db.exec('ALTER TABLE report_history ADD COLUMN feature_modules TEXT')
  }
  if (!columns.has('policy_observation')) {
    db.exec('ALTER TABLE report_history ADD COLUMN policy_observation TEXT')
  }
  if (!columns.has('desktop_build')) {
    db.exec('ALTER TABLE report_history ADD COLUMN desktop_build TEXT')
  }
  if (!columns.has('preflight')) {
    // Only rows present at migration qualify for the legacy latest-row exception.
    db.exec(`
      ALTER TABLE report_history ADD COLUMN preflight TEXT;
      ALTER TABLE report_history ADD COLUMN preflight_origin TEXT NOT NULL DEFAULT 'reported'
        CHECK (preflight_origin IN ('reported', 'legacy', 'restored'));
      UPDATE report_history SET preflight_origin = 'legacy';
    `)
  }
}

export function restoreReportHistory(db) {
  // Installation reconciliation clears observations whose previous assignment cannot be verified.
  const latest = db.prepare(`
    SELECT i.id, i.generation, i.sequence, i.received_at, i.os, i.version, a.binding
    FROM installation AS i JOIN assignment AS a ON a.id = i.id AND a.generation = i.generation
    WHERE i.active = 1 AND i.sequence > 0 AND i.received_at IS NOT NULL
      AND i.os IS NOT NULL AND i.version IS NOT NULL
      AND NOT EXISTS (
        SELECT 1 FROM report_history AS h WHERE h.binding = a.binding AND h.sequence >= i.sequence
      )
  `)
  const write = createHistoryWriter(db)
  for (const { binding, received_at: receivedAt, ...report } of latest.all()) {
    const time = Date.parse(receivedAt)
    if (!Number.isFinite(time) || new Date(time).toISOString() !== receivedAt) continue
    try {
      validateReport(report)
    } catch (error) {
      if (error.code !== 'invalid-report') throw error
      continue
    }
    write(binding, report.sequence, receivedAt, report.os, report.version)
  }
}

function isMissingTable(error) {
  if (!error || typeof error !== 'object' || typeof error.message !== 'string' ||
      !error.message.includes('no such table')) return false
  if (typeof error.errcode === 'number') return true
  return typeof error.code === 'string' &&
    (error.code.startsWith('ERR_SQLITE') || error.code.startsWith('SQLITE'))
}

function reconcileOptional(db, reconcile) {
  try {
    reconcile(db)
  } catch (error) {
    if (!isMissingTable(error)) throw error
  }
}

function reportsTransaction(db, operation) {
  if (db.isTransaction) return operation()
  db.exec('BEGIN IMMEDIATE')
  try {
    const result = operation()
    db.exec('COMMIT')
    return result
  } catch (error) {
    if (db.isTransaction) {
      try { db.exec('ROLLBACK') } catch {}
    }
    throw error
  }
}

export function reconcileReports(db, beforeRestore) {
  reportsTransaction(db, () => {
    reconcileReportHistory(db)
    // Watch evidence restoration depends on history rows that the latest-report
    // restore below could prune, so run it first. Older schemas may lack the
    // optional watch tables entirely.
    reconcileOptional(db, reconcileReportWatch)
    reconcileOptional(db, reconcileWatchEvidence)
    if (typeof beforeRestore === 'function') beforeRestore()
    restoreReportHistory(db)
  })
}

export function createReports(db) {
  const restoreWatchEvidence = createWatchEvidenceRestorer(db)
  const write = createHistoryWriter(db, binding => restoreWatchEvidence.restoreBinding(binding))
  const binding = db.prepare('SELECT binding FROM assignment WHERE id = ? AND site = ? AND generation = ?')
  const recent = db.prepare(`
    SELECT h.sequence, h.received_at AS receivedAt, h.os, h.version,
      h.feature_modules, h.policy_observation, h.desktop_build, h.preflight, h.preflight_origin
    FROM assignment AS a JOIN report_history AS h ON h.binding = a.binding
    WHERE a.id = ? AND a.site = ? AND a.generation = ?
    ORDER BY h.sequence DESC LIMIT ?
  `)
  return {
    binding: (id, site, generation) => binding.get(id, site, generation)?.binding,
    recent(id, site, generation, includeFeatures, policyContext, desktopContext, preflightContext) {
      const featureHistory = []
      const policyHistory = []
      const desktopHistory = []
      const preflightHistory = []
      const rows = recent.all(id, site, generation, historyLimit)
      const recentReports = rows.map(
        ({ feature_modules, policy_observation, desktop_build, preflight, preflight_origin, ...row }) => {
          if (includeFeatures) {
            const modules = readFeatureModules(feature_modules)
            if (modules) featureHistory.push({ sequence: row.sequence, modules })
          }
          if (policyContext) {
            policyHistory.push({ sequence: row.sequence, observation: readPolicyObservation(policy_observation) })
          }
          if (desktopContext) {
            desktopHistory.push({
              sequence: row.sequence,
              build: readDesktopBuild(desktop_build, feature_modules, row),
            })
          }
          if (preflightContext) {
            preflightHistory.push({
              sequence: row.sequence,
              preflight: readPreflightReport(preflight, preflight_origin, row, id, generation),
            })
          }
          return row
        },
      )
      if (policyContext) verifyLatestPolicyReport(recentReports[0], policyHistory[0]?.observation, policyContext)
      if (desktopContext) {
        verifyLatestDesktopReport(recentReports[0], desktopHistory[0]?.build, rows[0]?.desktop_build, desktopContext)
      }
      if (preflightContext) {
        verifyLatestPreflightReport(rows[0], preflightHistory[0]?.preflight, preflightContext)
      }
      return {
        recentReports,
        ...(featureHistory.length > 0 && { featureHistory }),
        ...(policyContext && {
          policyHistory: policyHistory.map(({ sequence, observation }) => {
            const entries = policyModules.filter(module => observation?.[module])
              .map(module => [module, observation[module]])
            return { sequence, observation: entries.length ? Object.fromEntries(entries) : null }
          }),
        }),
        ...(desktopContext && { desktopHistory }),
        ...(preflightContext && { preflightHistory }),
      }
    },
    write(binding, sequence, receivedAt, os, version, modules, observation, desktopBuild, preflight) {
      write(binding, sequence, receivedAt, os, version, modules, observation,
        JSON.stringify(desktopBuild ?? null), JSON.stringify(preflight ?? null), 'reported')
    },
  }
}
