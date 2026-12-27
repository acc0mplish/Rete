import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { actorHash } from './receipts.mjs'
import { fail, isDeviceId } from './validation.mjs'

const pageSize = 20
const cursorLifetime = 5 * 60_000
const eventKey = randomBytes(32)
const queryKeys = new Set(['device', 'site', 'action', 'cursor'])
const actions = new Set(['approve', 'revoke', 'invalidate'])

function parseQuery(params) {
  const seen = new Set()
  for (const [key, value] of params) {
    if (!queryKeys.has(key) || seen.has(key) || value === '') return null
    seen.add(key)
  }
  const device = params.get('device')
  const site = params.get('site')
  const action = params.get('action')
  if ((device !== null && (!isDeviceId(device) || /\s/u.test(device))) ||
      (site !== null && site.trim() === '') || (action !== null && !actions.has(action))) return null
  return { device, site, action, cursor: params.get('cursor') }
}

function readCursor(cursor, sign, now) {
  if (cursor.length > 512 || !/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{43}$/.test(cursor)) return null
  const [payload, signature] = cursor.split('.')
  const received = Buffer.from(signature, 'base64url')
  if (received.toString('base64url') !== signature || !timingSafeEqual(sign(payload), received)) return null
  const [binding, issuedAt, offset] = JSON.parse(Buffer.from(payload, 'base64url'))
  if (issuedAt > now || now - issuedAt >= cursorLifetime) return null
  return { binding, issuedAt, offset }
}

export function reconcileEnrollmentAudit(db) {
  db.exec(`
    CREATE INDEX IF NOT EXISTS enrollment_review_audit_scope
      ON enrollment_review_audit (organization_id, site_id, id);
    CREATE TABLE IF NOT EXISTS enrollment_audit_access (
      actor_hash TEXT NOT NULL,
      organization_id TEXT NOT NULL,
      scope_revision TEXT NOT NULL,
      device TEXT,
      site_id TEXT,
      action TEXT CHECK (action IN ('approve', 'revoke', 'invalidate')),
      recorded_at TEXT NOT NULL,
      result TEXT NOT NULL CHECK (result IN ('ok', 'invalid-query', 'cursor-expired')),
      returned_count INTEGER NOT NULL CHECK (returned_count BETWEEN 0 AND 20)
    ) STRICT;
  `)
}

export function createEnrollmentAudit(db, organizationId) {
  const cursorKey = randomBytes(32)
  const sign = payload => createHmac('sha256', cursorKey).update(payload).digest()
  const scoped = `FROM enrollment_review_audit
    WHERE organization_id = ? AND site_id IN (SELECT value FROM json_each(?))`
  const findDevice = db.prepare(`SELECT 1 ${scoped} AND id = ? LIMIT 1`)
  const find = db.prepare(`
    SELECT CAST(ordinal AS TEXT) AS event_ordinal, id, site_id AS siteId, action,
      CASE WHEN action = 'invalidate' THEN NULL ELSE actor END AS actor,
      recorded_at AS recordedAt, substr(spki_sha256, -12) AS fingerprintSuffix
    ${scoped} AND (? IS NULL OR id = ?) AND (? IS NULL OR site_id = ?)
      AND (? IS NULL OR action = ?)
    ORDER BY ordinal DESC
  `)
  const insert = db.prepare(`
    INSERT INTO enrollment_audit_access
      (actor_hash, organization_id, scope_revision, device, site_id, action, recorded_at, result, returned_count)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `)

  return ({ configured, admin, allowed, revision }, params) => {
    if (!admin) fail(403, 'forbidden')
    const query = parseQuery(params)
    const actor = actorHash(configured)
    const sites = JSON.stringify([...allowed].sort())
    const now = Date.now()

    // Return expected errors so the caller can commit the access record before throwing.
    function audit(result, page) {
      const device = query?.device
      const savedDevice = device !== null && device !== undefined &&
        findDevice.get(organizationId, sites, device) ? device : null
      const savedSite = allowed.has(query?.site) ? query.site : null
      const { changes } = insert.run(actor, organizationId, revision, savedDevice,
        savedSite, query?.action ?? null, new Date(now).toISOString(), result, page?.items.length ?? 0)
      if (changes !== 1) throw new Error('enrollment audit access insertion failed')
      return result === 'ok' ? { page } : { error: result }
    }

    if (!query) return audit('invalid-query')
    const { device, site, action, cursor } = query
    const previous = cursor === null ? null : readCursor(cursor, sign, now)
    if (cursor !== null && previous === null) return audit('cursor-expired')

    const snapshot = createHash('sha256')
      .update(JSON.stringify([organizationId, actor, revision, sites, device, site, action]))
    const offset = previous?.offset ?? 0
    const end = offset + pageSize
    let total = 0
    const items = []
    for (const { event_ordinal, ...item } of find.iterate(
      organizationId, sites, device, device, site, site, action, action,
    )) {
      snapshot.update(JSON.stringify([event_ordinal, item]))
      if (total >= offset && total < end) {
        const eventId = createHmac('sha256', eventKey)
          .update(JSON.stringify([organizationId, event_ordinal])).digest('hex')
        items.push({ eventId, ...item })
      }
      total++
    }

    const binding = snapshot.digest('base64url')
    if (previous && previous.binding !== binding) return audit('cursor-expired')
    let nextCursor = null
    if (end < total) {
      const payload = Buffer.from(JSON.stringify([binding, previous?.issuedAt ?? now, end])).toString('base64url')
      nextCursor = `${payload}.${sign(payload).toString('base64url')}`
    }
    return audit('ok', { scopeRevision: revision, total, items, nextCursor })
  }
}
