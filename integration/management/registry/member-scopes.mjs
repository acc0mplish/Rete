import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { validId } from '../server/config.mjs'
import { actorHash } from './receipts.mjs'
import { fail } from './validation.mjs'

const pageSize = 20
const cursorLifetime = 5 * 60_000
const queryKeys = new Set(['role', 'site', 'member', 'cursor'])
const expired = () => fail(400, 'cursor-expired')

function parseQuery(params) {
  const query = new Map()
  for (const [key, value] of params) {
    if (!queryKeys.has(key) || query.has(key) || value === '') fail(400, 'invalid-query')
    query.set(key, value)
  }
  const role = query.get('role') ?? null
  const member = query.get('member') ?? null
  if ((role !== null && role !== 'admin' && role !== 'viewer') ||
      (member !== null && !validId(member))) fail(400, 'invalid-query')
  return { role, siteId: query.get('site') ?? null, member, cursor: query.get('cursor') ?? null }
}

export function reconcileMemberScopes(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS member_scope_read_audit (
      organization_id TEXT NOT NULL,
      actor_hash TEXT NOT NULL,
      recorded_at TEXT NOT NULL,
      returned_count INTEGER NOT NULL CHECK (returned_count BETWEEN 0 AND 20)
    ) STRICT;
  `)
}

export function createMemberScopes({ db, organizationId, members, scope, transact }) {
  const key = randomBytes(32)
  const sign = payload => createHmac('sha256', key).update(payload).digest()
  const audit = db.prepare(`
    INSERT INTO member_scope_read_audit (organization_id, actor_hash, recorded_at, returned_count)
    VALUES (?, ?, ?, ?)
  `)
  const scopes = [...members.keys()].sort().map(id => {
    const { configured, admin, allowed } = scope(members.get(id))
    return { id, label: configured.label, role: configured.role, siteIds: admin ? null : [...allowed].sort() }
  })
  const ordered = [...scopes.filter(item => item.role === 'admin'), ...scopes.filter(item => item.role === 'viewer')]

  function readCursor(cursor, now) {
    if (cursor.length > 512 || !/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{43}$/.test(cursor)) expired()
    const [payload, signature] = cursor.split('.')
    const received = Buffer.from(signature, 'base64url')
    if (received.toString('base64url') !== signature || !timingSafeEqual(sign(payload), received)) expired()
    const decoded = Buffer.from(payload, 'base64url')
    if (decoded.toString('base64url') !== payload) expired()
    const [binding, issuedAt, offset] = JSON.parse(decoded.toString('utf8'))
    if (issuedAt > now || now - issuedAt >= cursorLifetime) expired()
    return { binding, issuedAt, offset }
  }

  return (principal, params) => {
    const access = scope(principal)
    if (!access.admin) fail(403, 'forbidden')
    const { role, siteId, member, cursor } = parseQuery(params)
    if (siteId !== null && !access.allowed.has(siteId)) fail(404, 'not-found')

    return transact(() => {
      const now = Date.now()
      const previous = cursor === null ? null : readCursor(cursor, now)
      const actor = actorHash(access.configured)
      const counts = { admin: 0, viewer: 0 }
      const matching = ordered.filter(item =>
        (member === null || item.id === member) &&
        (siteId === null || item.siteIds === null || item.siteIds.includes(siteId)))
      const selected = matching.filter(item => {
        counts[item.role]++
        return role === null || item.role === role
      })
      const binding = createHash('sha256').update(JSON.stringify([
        organizationId, actor, access.revision, role, siteId, member, matching,
      ])).digest('hex')
      if (previous && previous.binding !== binding) expired()

      const offset = previous?.offset ?? 0
      const end = offset + pageSize
      const items = selected.slice(offset, end).map(item => ({
        ...item, siteIds: item.siteIds === null ? null : [...item.siteIds],
      }))
      let nextCursor = null
      if (end < selected.length) {
        const payload = Buffer.from(JSON.stringify([binding, previous?.issuedAt ?? now, end])).toString('base64url')
        nextCursor = `${payload}.${sign(payload).toString('base64url')}`
      }
      const result = audit.run(organizationId, actor, new Date(now).toISOString(), items.length)
      if (result.changes !== 1) throw new Error('member scope audit insertion failed')
      return { scopeRevision: access.revision, role, siteId, member, counts, items, nextCursor }
    })
  }
}
