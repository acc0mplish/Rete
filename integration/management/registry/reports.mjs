import { validFeatureQuery } from './features.mjs'
import { validPolicyObservation } from './policy-observation.mjs'
import { requireReportWrite } from './report-write.mjs'
import { fail, validDesktopBuild, validateReport } from './validation.mjs'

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

function readDesktopBuild(stored, featureModules, report) {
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

function verifyLatestDesktopReport(latest, entry, stored, { sequence, received_at, desktopBuild }) {
  // A site move clears observations but preserves the sequence to reject replays.
  if (received_at === null && sequence >= 0 && !latest && desktopBuild == null) return
  if (!latest || latest.sequence !== sequence || sequence <= 0 || latest.receivedAt !== received_at) {
    fail(503, 'unavailable')
  }
  if (stored === null) return
  if (desktopBuild == null && entry.build === null) return
  const { receivedAt, ...current } = desktopBuild ?? {}
  if (entry.build === null || !validDesktopBuild(current) ||
      Object.keys(entry.build).some(key => entry.build[key] !== current[key])) {
    fail(503, 'unavailable')
  }
}

function createHistoryWriter(db) {
  const insert = db.prepare(`
    INSERT INTO report_history (
      binding, sequence, received_at, os, version, feature_modules, policy_observation, desktop_build
    )
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `)
  const prune = db.prepare(`
    DELETE FROM report_history
    WHERE binding = ? AND sequence < (
      SELECT sequence FROM report_history WHERE binding = ?
      ORDER BY sequence DESC LIMIT 1 OFFSET ?
    )
  `)
  const overflow = db.prepare('SELECT 1 FROM report_history WHERE binding = ? LIMIT 1 OFFSET ?')
  return (binding, sequence, receivedAt, os, version, modules, observation, storedDesktopBuild = null) => {
    const featureModules = modules === undefined ? null : JSON.stringify(modules)
    const policyObservation = observation === undefined ? null : JSON.stringify(observation)
    requireReportWrite(insert.run(
      binding, sequence, receivedAt, os, version, featureModules, policyObservation, storedDesktopBuild,
    ))
    prune.run(binding, binding, historyLimit - 1)
    if (overflow.get(binding, historyLimit)) throw new Error('Report history limit exceeded')
  }
}

export function reconcileReports(db) {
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

export function createReports(db) {
  const write = createHistoryWriter(db)
  const binding = db.prepare('SELECT binding FROM assignment WHERE id = ? AND site = ? AND generation = ?')
  const recent = db.prepare(`
    SELECT h.sequence, h.received_at AS receivedAt, h.os, h.version,
      h.feature_modules, h.policy_observation, h.desktop_build
    FROM assignment AS a JOIN report_history AS h ON h.binding = a.binding
    WHERE a.id = ? AND a.site = ? AND a.generation = ?
    ORDER BY h.sequence DESC LIMIT ?
  `)
  return {
    binding: (id, site, generation) => binding.get(id, site, generation)?.binding,
    recent(id, site, generation, includeFeatures, policyContext, desktopContext) {
      const featureHistory = []
      const policyHistory = []
      const desktopHistory = []
      const rows = recent.all(id, site, generation, historyLimit)
      const recentReports = rows.map(
        ({ feature_modules, policy_observation, desktop_build, ...row }) => {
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
          return row
        },
      )
      if (policyContext) verifyLatestPolicyReport(recentReports[0], policyHistory[0]?.observation, policyContext)
      if (desktopContext) {
        verifyLatestDesktopReport(recentReports[0], desktopHistory[0], rows[0]?.desktop_build, desktopContext)
      }
      return {
        recentReports,
        ...(featureHistory.length > 0 && { featureHistory }),
        ...(policyContext && { policyHistory }),
        ...(desktopContext && { desktopHistory }),
      }
    },
    write(binding, sequence, receivedAt, os, version, modules, observation, desktopBuild) {
      write(binding, sequence, receivedAt, os, version, modules, observation, JSON.stringify(desktopBuild ?? null))
    },
  }
}
