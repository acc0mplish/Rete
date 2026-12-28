import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { prepareAccessAudit } from './access-audit.mjs'
import { actorHash, isOperationId } from './receipts.mjs'
import { fail, isDeviceId } from './validation.mjs'

const pageSize = 20
const grantLifetime = 60 * 60_000
const cursorLifetime = 5 * 60_000
const queryKeys = new Set(['device', 'team', 'action', 'generation', 'site', 'cursor', 'grant'])
const expired = () => fail(400, 'cursor-expired')
const corrupt = () => fail(503, 'unavailable')
const changesOnly = "action IN ('share', 'revoke')"
const columns = `CAST(rowid AS TEXT) AS ordinal, actor_hash, action, recorded_at,
  expires_at, id, team_id, site_id, generation, grant_id, returned_count`

function parseQuery(params, allowed) {
  const query = new Map()
  for (const [key, value] of params) {
    if (!queryKeys.has(key) || query.has(key) || value === '') fail(400, 'invalid-query')
    query.set(key, value)
  }
  const device = query.get('device') ?? null
  const team = query.get('team') ?? null
  const action = query.get('action') ?? null
  const site = query.get('site') ?? null
  const cursor = query.get('cursor') ?? null
  const grant = query.get('grant') ?? null
  const generationText = query.get('generation') ?? null
  const generation = generationText === null ? null : Number(generationText)
  if ((device !== null && !isDeviceId(device)) || (team !== null && !isDeviceId(team)) ||
      (action !== null && action !== 'share' && action !== 'revoke')) fail(400, 'invalid-query')
  if (generation !== null && (device === null || !Number.isSafeInteger(generation) ||
      generation < 1 || String(generation) !== generationText)) fail(400, 'invalid-query')
  if (site !== null && (site.trim() === '' || !allowed.has(site))) fail(400, 'invalid-query')
  if (grant !== null && (!isOperationId(grant) || device === null || team === null ||
      generation === null || site === null || action !== null || cursor !== null)) fail(400, 'invalid-query')
  return { device, team, action, generation, site, cursor, grant }
}

function timestamp(value) {
  const time = Date.parse(value)
  if (typeof value !== 'string' || value.length !== 24 ||
      !Number.isFinite(time) || new Date(time).toISOString() !== value) corrupt()
  return time
}

function validateRow(row) {
  if (!isOperationId(row.grant_id) || !isDeviceId(row.id) || !isDeviceId(row.team_id) ||
      typeof row.site_id !== 'string' || row.site_id.trim() === '' ||
      !Number.isSafeInteger(row.generation) || row.generation < 1 ||
      !/^[0-9a-f]{64}$/.test(row.actor_hash) || row.returned_count !== null) corrupt()
  const recorded = timestamp(row.recorded_at)
  const expires = timestamp(row.expires_at)
  if (recorded >= expires || (row.action === 'share' && expires - recorded !== grantLifetime)) corrupt()
  return recorded
}

function validateGrant(row, history) {
  const [share, revoke] = history
  if (history.length > 2 || share?.action !== 'share' ||
      (share.ordinal !== row.ordinal && revoke?.ordinal !== row.ordinal)) corrupt()
  const sharedAt = validateRow(share)
  if (revoke && (revoke.action !== 'revoke' || validateRow(revoke) < sharedAt ||
      revoke.id !== share.id || revoke.team_id !== share.team_id || revoke.site_id !== share.site_id ||
      revoke.generation !== share.generation || revoke.expires_at !== share.expires_at)) corrupt()
}

export function reconcileTeamBookAudit(db) {
  db.exec(`
    CREATE INDEX IF NOT EXISTS team_book_audit_changes
      ON team_book_audit (organization_id) WHERE ${changesOnly};
    CREATE INDEX IF NOT EXISTS team_book_audit_grant_changes
      ON team_book_audit (organization_id, grant_id) WHERE ${changesOnly};
    CREATE TABLE IF NOT EXISTS team_book_audit_access (
      organization_id TEXT NOT NULL,
      actor_hash TEXT NOT NULL,
      recorded_at TEXT NOT NULL,
      returned_count INTEGER NOT NULL CHECK (returned_count BETWEEN 0 AND ${pageSize})
    ) STRICT;
  `)
}

export function createTeamBookAudit({ db, organizationId, scope, transact }) {
  const key = randomBytes(32)
  const sign = payload => createHmac('sha256', key).update(payload).digest()
  const matching = db.prepare(`
    SELECT ${columns} FROM team_book_audit
    WHERE organization_id = ? AND ${changesOnly}
      AND site_id IN (SELECT value FROM json_each(?))
      AND (? IS NULL OR id = ?) AND (? IS NULL OR team_id = ?) AND (? IS NULL OR action = ?)
      AND (? IS NULL OR generation = ?) AND (? IS NULL OR site_id = ?)
      AND (? IS NULL OR grant_id = ?)
    ORDER BY rowid DESC
  `)
  const byGrant = db.prepare(`
    SELECT ${columns} FROM team_book_audit
    WHERE organization_id = ? AND grant_id = ? AND ${changesOnly}
    ORDER BY rowid LIMIT 3
  `)
  const audit = prepareAccessAudit(db, 'team_book_audit_access')

  function readCursor(cursor, now) {
    if (cursor.length > 512 || !/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{43}$/.test(cursor)) expired()
    const [payload, signature] = cursor.split('.')
    const received = Buffer.from(signature, 'base64url')
    if (received.toString('base64url') !== signature || !timingSafeEqual(sign(payload), received)) expired()
    const [snapshot, issuedAt, offset] = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'))
    if (issuedAt > now || now - issuedAt >= cursorLifetime) expired()
    return { snapshot, issuedAt, offset }
  }

  return (member, params) => {
    const { configured, admin, allowed, revision } = scope(member)
    if (!admin) fail(403, 'forbidden')
    const { device, team, action, generation, site, cursor, grant } = parseQuery(params, allowed)
    const actor = actorHash(configured)
    return transact(() => {
      const now = Date.now()
      const previous = cursor === null ? null : readCursor(cursor, now)
      const offset = previous?.offset ?? 0
      const end = offset + pageSize
      const items = []
      let total = 0
      const filters = [organizationId, actor, revision, device, team, action]
      if (generation !== null) filters.push(generation)
      if (site !== null) filters.push(site)
      const hash = createHash('sha256').update(JSON.stringify(filters))
      for (const row of matching.iterate(organizationId, JSON.stringify([...allowed]),
        device, device, team, team, action, action, generation, generation, site, site, grant, grant)) {
        validateGrant(row, byGrant.all(organizationId, row.grant_id))
        hash.update(JSON.stringify(row))
        if (total >= offset && total < end) {
          items.push({
            action: row.action, recordedAt: row.recorded_at, expiresAt: row.expires_at,
            id: row.id, teamId: row.team_id, siteId: row.site_id, generation: row.generation,
            grantId: row.grant_id, actor: row.actor_hash === actor ? 'self' : 'admin',
          })
        }
        total++
      }
      const snapshot = hash.digest('hex')
      if (previous && previous.snapshot !== snapshot) expired()
      let nextCursor = null
      if (end < total) {
        const payload = Buffer.from(JSON.stringify([snapshot, previous?.issuedAt ?? now, end])).toString('base64url')
        nextCursor = `${payload}.${sign(payload).toString('base64url')}`
      }
      if (!audit.write(organizationId, actor, new Date(now).toISOString(), items.length)) corrupt()
      return {
        scopeRevision: revision, device, team, action, total, items, nextCursor,
        ...(generation === null ? {} : { generation }),
        ...(site === null ? {} : { site }),
        ...(grant === null ? {} : { grant }),
      }
    })
  }
}
