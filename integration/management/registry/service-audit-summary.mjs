import { validId } from '../server/config.mjs'
import { actorHash } from './receipts.mjs'
import { fail } from './validation.mjs'

const sources = [
  ['inventory:read', 'service_inventory_audit'],
  ['report-watches:read', 'service_watch_audit'],
  ['policy-evidence:read', 'service_policy_audit'],
]

export function validServiceAuditSummaryQuery(params) {
  return params instanceof URLSearchParams &&
    (params.size === 0 || (params.size === 1 && Boolean(params.get('siteId')?.trim())))
}

export function reconcileServiceAuditSummary(db) {
  for (const [, table] of sources) {
    db.exec(`
      CREATE INDEX IF NOT EXISTS ${table}_scope_time
      ON ${table}(organization_id, site_id, received_at);
    `)
  }
  db.exec(`
    CREATE TABLE IF NOT EXISTS service_summary_read_audit (
      organization_id TEXT NOT NULL,
      actor_hash TEXT NOT NULL,
      recorded_at TEXT NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS service_site_summary_read_audit (
      organization_id TEXT NOT NULL,
      actor_hash TEXT NOT NULL,
      site_id TEXT NOT NULL,
      recorded_at TEXT NOT NULL
    ) STRICT
  `)
}

export function createServiceAuditSummary({ db, organizationId, scope, transact }) {
  db.function('identified_service_audit', { deterministic: true }, (service, group) =>
    Number(validId(service) && typeof group === 'string' && /^[0-9a-f]{64}$/.test(group)))

  const summaries = sources.map(([action, table]) => [action, db.prepare(`
    SELECT count(*) FILTER (WHERE result = 'ok') AS ok,
      count(*) FILTER (WHERE result = 'denied') AS denied,
      count(*) FILTER (WHERE result = 'invalid-query') AS invalidQuery,
      count(*) FILTER (WHERE result = 'cursor-expired') AS cursorExpired,
      coalesce(sum(returned_count) FILTER (WHERE result = 'ok'), 0) AS returnedCount,
      max(received_at) AS lastAt
    FROM ${table}
    WHERE organization_id = ? AND site_id IN (SELECT value FROM json_each(?))
      AND received_at > ? AND received_at <= ?
      AND identified_service_audit(service_id, group_id)
  `)])
  const audit = db.prepare(`
    INSERT INTO service_summary_read_audit (organization_id, actor_hash, recorded_at) VALUES (?, ?, ?)
  `)
  const siteAudit = db.prepare(`
    INSERT INTO service_site_summary_read_audit (organization_id, actor_hash, site_id, recorded_at) VALUES (?, ?, ?, ?)
  `)

  return (member, params) => {
    const now = Date.now()
    const access = scope(member, now)
    if (!access.admin) fail(403, 'forbidden')
    if (!validServiceAuditSummaryQuery(params)) fail(400, 'invalid-query')
    const siteId = params.get('siteId')
    if (siteId !== null && !access.allowed.has(siteId)) fail(403, 'forbidden')

    return transact(() => {
      const asOf = new Date(now).toISOString()
      const from = new Date(now - 86_400_000).toISOString()
      const sites = JSON.stringify(siteId === null ? [...access.allowed] : [siteId])
      const items = summaries.map(([action, statement]) => ({
        action, ...statement.get(organizationId, sites, from, asOf),
      }))
      const actor = actorHash(access.configured)
      const { changes } = siteId === null
        ? audit.run(organizationId, actor, asOf)
        : siteAudit.run(organizationId, actor, siteId, asOf)
      if (changes !== 1) throw new Error('service summary audit insertion failed')
      return { scopeRevision: access.revision, asOf, from, items, ...(siteId === null ? {} : { siteId }) }
    })
  }
}
