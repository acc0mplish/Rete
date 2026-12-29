import { actorHash, isOperationId } from './receipts.mjs'
import { fail } from './validation.mjs'

function createIncidentAudit(db, organizationId) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS relay_incident_read_audit (
      organization_id TEXT NOT NULL,
      actor_hash TEXT NOT NULL,
      recorded_at TEXT NOT NULL,
      returned_count INTEGER NOT NULL CHECK (returned_count BETWEEN 0 AND 9007199254740991)
    ) STRICT
  `)
  const insert = db.prepare(`
    INSERT INTO relay_incident_read_audit (organization_id, actor_hash, recorded_at, returned_count)
    VALUES (?, ?, ?, ?)
  `)
  const find = db.prepare(`
    SELECT organization_id, actor_hash, recorded_at, returned_count
    FROM relay_incident_read_audit WHERE rowid = ?
  `)
  return (actor, asOf, count) => {
    const result = insert.run(organizationId, actor, asOf, count)
    if (result.changes !== 1) fail(503, 'unavailable')
    const row = find.get(result.lastInsertRowid)
    if (row?.organization_id !== organizationId || row.actor_hash !== actor ||
        row.recorded_at !== asOf || row.returned_count !== count) fail(503, 'unavailable')
  }
}

function groupIncidents(devices, now, checkActiveBinding, project) {
  const groups = new Map()
  for (const saved of devices) {
    checkActiveBinding(saved)
    const incident = project(saved, now)
    if (incident === null) continue
    if (!isOperationId(saved.binding)) fail(503, 'unavailable')
    const { pool, state, lastFailureAt } = incident
    const group = groups.get(pool) ?? {
      pool, affected: 0, failed: 0, confirming: 0, unknown: 0, outage: 0, suspended: 0, lastFailureAt,
    }
    group.affected++
    group[state]++
    if (lastFailureAt > group.lastFailureAt) group.lastFailureAt = lastFailureAt
    groups.set(pool, group)
  }
  return [...groups.values()].sort((left, right) => left.pool - right.pool)
}

export function createRelayIncidentReader({
  db, organizationId, scope, transact, readScopedDevices, checkActiveBinding, project,
}) {
  const audit = createIncidentAudit(db, organizationId)
  return function readIncidents(member, params) {
    const access = scope(member)
    if (!access.admin) fail(403, 'forbidden')
    if (!(params instanceof URLSearchParams) || params.size !== 0) fail(400, 'invalid-query')
    try {
      return transact(() => {
        const now = Date.now()
        const asOf = new Date(now).toISOString()
        const items = groupIncidents(readScopedDevices(access.allowed), now, checkActiveBinding, project)
        audit(actorHash(access.configured), asOf, items.length)
        return { scopeRevision: access.revision, asOf, items }
      })
    } catch (error) {
      if (error.status) throw error
      fail(503, 'unavailable')
    }
  }
}
