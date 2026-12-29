import { prepareDeviceAuditRead } from './registry/device-audit-read.mjs'
import { validateAuditCheckpoint } from './registry/device-audit-checkpoint.mjs'
import { isOperationId } from './registry/receipts.mjs'
import { createTeamBookAudit } from './registry/team-book-audit.mjs'
import { fail, isDeviceId } from './registry/validation.mjs'

const day = 86_400_000
const maxRows = 100

export function parseAuditQuery(input) {
  const { id, generation, from, until, teamId = null, grantId = null } = input ?? {}
  if (!isDeviceId(id) || !Number.isSafeInteger(generation) || generation < 1 ||
      !Number.isSafeInteger(from) || !Number.isSafeInteger(until) ||
      from < 0 || until > 253_402_300_799_999 || until <= from || until - from > 30 * day ||
      (teamId !== null || grantId !== null) && (!isDeviceId(teamId) || !isOperationId(grantId))) {
    fail(400, 'invalid-query')
  }
  return Object.freeze({ id, generation, from, until, teamId, grantId })
}

export function prepareAuditQuery(db) {
  const readDevice = prepareDeviceAuditRead(db)
  // Each reader keeps its existing validation and access-audit behavior.
  const readAdmin = (query, context) => {
    if (query.grantId === null) return []
    const { organization, site, actor, revision } = context
    const project = createTeamBookAudit({
      db, organizationId: organization,
      scope: () => ({ configured: actor, admin: true, allowed: new Set([site]), revision }),
      transact: operation => operation(),
    })
    const page = project(actor, new URLSearchParams({
      device: query.id, generation: String(query.generation), site,
      team: query.teamId, grant: query.grantId,
    }))
    if (page.total > 2 || page.nextCursor !== null) fail(503, 'unavailable')
    return page.items.filter(item => {
      const time = Date.parse(item.recordedAt)
      return time >= query.from && time < query.until
    }).map(({ action, recordedAt, actor }) => Object.freeze({ source: 'admin', action, recordedAt, actor }))
  }

  return (query, context) => {
    const checkpoint = context.checkpoint === null ? undefined : validateAuditCheckpoint(context.checkpoint)
    const key = { organization: context.organization, id: query.id, generation: query.generation }
    const verified = readDevice(key, checkpoint)
    const rows = []
    for (const { sequence, receivedAt, record } of verified.rows) {
      if (receivedAt === null || receivedAt < query.from || receivedAt >= query.until) continue
      if (rows.length === maxRows) fail(400, 'query-limit')
      const { timestamp, event, module, reason } = JSON.parse(record)
      rows.push(Object.freeze({ source: 'device', sequence, receivedAt, timestamp, event, module, reason }))
    }
    rows.push(...readAdmin(query, context))
    if (rows.length > maxRows) fail(400, 'query-limit')
    return {
      rows: Object.freeze(rows),
      version: JSON.stringify([verified.anchor.next, verified.anchor.head, verified.next, verified.head, rows]),
    }
  }
}
