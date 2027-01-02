import { existsSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { validOutcome } from '../registry/incident-recovery-proof.mjs'

const limit = 50

function failure(message, status) {
  const error = new Error(message)
  error.status = status
  return error
}

function adminScope(session) {
  const organizationId = session?.organization?.id
  const permission = session?.permissions?.organization
  const role = session?.principal?.role
  const permitted = permission === true
  if (role !== 'admin' || typeof organizationId !== 'string' || organizationId.length === 0 || !permitted) {
    throw failure('incident-forbidden', 403)
  }
  if (!Array.isArray(session?.scope?.sites)) throw failure('incident-forbidden', 403)
  const sites = []
  const seen = new Set()
  for (const site of session.scope.sites) {
    const id = site?.id
    if (typeof id !== 'string' || id.length === 0 || id.includes('\0')) {
      throw failure('incident-forbidden', 403)
    }
    if (!seen.has(id)) {
      seen.add(id)
      sites.push(id)
    }
  }
  return { organizationId, sites }
}

export function readIncidentDeliveries(session) {
  const { organizationId, sites } = adminScope(session)
  const path = process.env.RETE_INCIDENT_DB
  if (typeof path !== 'string' || path.length === 0 || !existsSync(path)) {
    throw failure('incident-not-found', 404)
  }
  let db
  try {
    db = new DatabaseSync(path, { readOnly: true })
  } catch {
    throw failure('incident-not-found', 404)
  }
  try {
    db.exec('PRAGMA busy_timeout = 1000')
    db.exec('BEGIN DEFERRED')
    try {
      if (sites.length === 0) {
        db.exec('COMMIT')
        return { items: [] }
      }
      const marks = sites.map(() => '?').join(', ')
      const incidents = db.prepare(`
        SELECT id, source, state, assignee, openedAt FROM (
          SELECT id, source, state, assignee, openedAt
          FROM workflow_incidents
          WHERE organization = ? AND site IN (${marks})
          ORDER BY openedAt DESC, id DESC
          LIMIT ${limit}
        )
        ORDER BY openedAt, id
      `).all(organizationId, ...sites)
      const attempts = db.prepare(`
        SELECT route, attempt, at, status
        FROM workflow_attempts
        WHERE organization = ? AND id = ?
        ORDER BY at, rowid
      `)
      const hasRecovery = db.prepare(`
        SELECT 1 AS present FROM sqlite_master
        WHERE type = 'table' AND name = 'workflow_recovery'
      `).get() !== undefined
      const recovery = hasRecovery
        ? db.prepare(`
          SELECT kind, checkedAt FROM workflow_recovery
          WHERE organization = ? AND id = ? AND typeof(kind) = 'text'
            AND typeof(checkedAt) = 'integer'
            AND checkedAt BETWEEN 0 AND 8640000000000000
        `)
        : null
      const items = incidents.map(row => {
        const item = {
          id: row.id,
          source: row.source,
          state: row.state,
          assignee: row.assignee ?? null,
          openedAt: Number(row.openedAt),
          attempts: attempts.all(organizationId, row.id).map(attempt => ({
            route: attempt.route,
            attempt: Number(attempt.attempt),
            at: Number(attempt.at),
            status: attempt.status,
          })),
        }
        if (recovery && row.state === 'resolved') {
          const proof = recovery.get(organizationId, row.id)
          if (proof && validOutcome({ source: row.source, openedAt: item.openedAt }, proof)) {
            item.recovery = { kind: proof.kind, checkedAt: proof.checkedAt }
          }
        }
        return item
      })
      db.exec('COMMIT')
      return { items }
    } catch (error) {
      try {
        db.exec('ROLLBACK')
      } catch {
        // The read transaction may already be closed.
      }
      throw error
    }
  } finally {
    db.close()
  }
}
