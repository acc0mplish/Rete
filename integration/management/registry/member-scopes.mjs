import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { validId } from '../server/config.mjs'
import { prepareAccessAudit } from './access-audit.mjs'
import { memberCoversSite } from './address-book-projection.mjs'
import { actorHash, isOperationId } from './receipts.mjs'
import { fail, isDeviceId } from './validation.mjs'

const pageSize = 20
const cursorLifetime = 5 * 60_000
const queryKeys = new Set(['role', 'site', 'member', 'cursor', 'device', 'generation', 'team', 'name', 'grant',
  'unassigned', 'deviceCounts', 'devicePresence'])
const expired = () => fail(400, 'cursor-expired')

function parseQuery(params, teamIds) {
  const query = new Map()
  for (const [key, value] of params) {
    if (!queryKeys.has(key) || query.has(key) || value === '') fail(400, 'invalid-query')
    query.set(key, value)
  }
  const role = query.get('role') ?? null
  const member = query.get('member') ?? null
  const name = query.get('name') ?? null
  const siteId = query.get('site') ?? null
  const device = query.get('device') ?? null
  const team = query.get('team') ?? null
  const grant = query.get('grant') ?? null
  const rawGeneration = query.get('generation') ?? null
  const generation = rawGeneration === null ? null : Number(rawGeneration)
  const unassigned = query.has('unassigned')
  const deviceCounts = query.has('deviceCounts')
  const devicePresence = query.get('devicePresence') ?? null
  if (deviceCounts && (query.get('deviceCounts') !== '1' ||
      device !== null || rawGeneration !== null || grant !== null)) fail(400, 'invalid-query')
  if (devicePresence !== null && (!deviceCounts || (devicePresence !== 'empty' && devicePresence !== 'present'))) {
    fail(400, 'invalid-query')
  }
  if (unassigned && (query.get('unassigned') !== '1' || role !== 'viewer' ||
      siteId !== null || device !== null || rawGeneration !== null || grant !== null)) {
    fail(400, 'invalid-query')
  }
  if ((role !== null && role !== 'admin' && role !== 'viewer') ||
      (member !== null && !validId(member))) fail(400, 'invalid-query')
  if (name !== null && (name.length > 80 || name.trim() !== name || /[\p{Cc}\p{Cs}\uFFFD]/u.test(name))) {
    fail(400, 'invalid-query')
  }
  if ((device === null) !== (generation === null) ||
      (device !== null && (siteId === null || !isDeviceId(device) ||
        !Number.isSafeInteger(generation) || generation < 1 || String(generation) !== rawGeneration))) {
    fail(400, 'invalid-query')
  }
  if (team !== null && team !== '*' && team !== '~' && !teamIds.has(team)) {
    fail(400, 'invalid-query')
  }
  if (grant !== null && (!isOperationId(grant) || role !== 'viewer' || device === null ||
      siteId === null || siteId.trim() === '' || team === null || team === '*' || team === '~' ||
      member !== null || name !== null)) {
    fail(400, 'invalid-query')
  }
  return {
    role, siteId, member, cursor: query.get('cursor') ?? null, device, generation, team, name, grant, unassigned,
    deviceCounts, devicePresence,
  }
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

export function createMemberScopes({
  db, organizationId, members, memberTeams, scope, projectMember = scope, transact, withActiveGrant, findBound, inScope,
  readScopedDevices,
}) {
  const key = randomBytes(32)
  const sign = payload => createHmac('sha256', key).update(payload).digest()
  const audit = prepareAccessAudit(db, 'member_scope_read_audit')
  const { catalog, membership, teamIds } = memberTeams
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

  return (principal, params, includeCoverage = false) => {
    const access = scope(principal)
    if (!access.admin) fail(403, 'forbidden')
    const {
      role, siteId, member, cursor, device, generation, team, name, grant, unassigned, deviceCounts, devicePresence,
    } = parseQuery(params, teamIds)
    if (includeCoverage && grant === null) fail(400, 'invalid-query')
    if (siteId !== null && !access.allowed.has(siteId)) fail(404, 'not-found')

    function readPage() {
      const saved = device === null ? null : findBound.get(device)
      if (device !== null && (!saved || !isOperationId(saved.binding) || !inScope(saved, access.allowed) ||
          saved.site !== siteId || saved.generation !== generation)) fail(404, 'not-found')

      const now = Date.now()
      const previous = cursor === null ? null : readCursor(cursor, now)
      const actor = actorHash(access.configured)
      const counts = { admin: 0, viewer: 0 }
      const scopes = [...members.keys()].sort().map(id => {
        const { configured, admin, allowed } = projectMember(members.get(id))
        return { id, label: configured.label, role: configured.role, siteIds: admin ? null : [...allowed].sort() }
      })
      const ordered = [...scopes.filter(item => item.role === 'admin'), ...scopes.filter(item => item.role === 'viewer')]
      const withTeams = team === null ? [] : ordered.map(item => ({ ...item, teamIds: membership.get(item.id) ?? [] }))
      const candidates = team === null ? ordered : withTeams
      const normalizedName = name === null ? null : name.normalize('NFC').toLowerCase()
      const devicesBySite = new Map()
      let totalDevices = 0
      if (deviceCounts) {
        const allowed = siteId === null ? access.allowed : new Set([siteId])
        const devices = readScopedDevices(allowed)
        totalDevices = devices.length
        for (const { site } of devices) devicesBySite.set(site, (devicesBySite.get(site) ?? 0) + 1)
      }
      const countDevices = item => item.siteIds === null ? totalDevices :
        item.siteIds.reduce((total, site) => total + (devicesBySite.get(site) ?? 0), 0)
      const matching = candidates.filter(item =>
        (!unassigned || (item.role === 'viewer' && item.siteIds.length === 0)) &&
        (member === null || item.id === member) &&
        (normalizedName === null || item.label.normalize('NFC').toLowerCase().includes(normalizedName)) &&
        (siteId === null || memberCoversSite(item.siteIds, siteId)) &&
        (team === null || team === '*' || (team === '~' ? item.teamIds.length === 0 : item.teamIds.includes(team))) &&
        (devicePresence === null || (countDevices(item) === 0) === (devicePresence === 'empty')))
      const selected = matching.filter(item => {
        counts[item.role]++
        return role === null || item.role === role
      })
      let coverage
      if (includeCoverage) {
        let otherSites = 0
        let unassigned = 0
        for (const item of withTeams) {
          if (item.role !== 'viewer' || !item.teamIds.includes(team) || item.siteIds.includes(siteId)) continue
          if (item.siteIds.length === 0) unassigned++
          else otherSites++
        }
        coverage = { total: counts.viewer + otherSites + unassigned, otherSites, unassigned }
      }
      const binding = createHash('sha256').update(JSON.stringify([
        organizationId, actor, access.revision, role, siteId, member, matching,
        ...(saved ? [device, generation, saved.binding] : []),
        ...(team === null ? [] : [team, catalog]),
        ...(name === null ? [] : [name]),
        ...(grant === null ? [] : [['grant', grant]]),
        ...(unassigned ? [['unassigned', true]] : []),
        ...(coverage ? [['coverage', coverage]] : []),
        ...(deviceCounts ? [['deviceCounts', [...devicesBySite.keys()].sort().map(site =>
          [site, devicesBySite.get(site)])]] : []),
        ...(devicePresence === null ? [] : [['devicePresence', devicePresence]]),
      ])).digest('hex')
      if (previous && previous.binding !== binding) expired()

      const offset = previous?.offset ?? 0
      const end = offset + pageSize
      const items = selected.slice(offset, end).map(item => ({
        ...item, siteIds: item.siteIds === null ? null : saved ? [siteId] : [...item.siteIds],
        ...(team === null ? {} : { teamIds: [...item.teamIds] }),
        ...(deviceCounts ? { deviceCount: countDevices(item) } : {}),
      }))
      let nextCursor = null
      if (end < selected.length) {
        const payload = Buffer.from(JSON.stringify([binding, previous?.issuedAt ?? now, end])).toString('base64url')
        nextCursor = `${payload}.${sign(payload).toString('base64url')}`
      }
      if (!audit.write(organizationId, actor, new Date(now).toISOString(), items.length)) {
        throw new Error('member scope audit insertion failed')
      }
      return {
        scopeRevision: access.revision, role, siteId, member, counts, items, nextCursor,
        ...(saved ? { device, generation } : {}),
        ...(team === null ? {} : { team, teams: catalog.map(entry => ({ ...entry })) }),
        ...(name === null ? {} : { name }),
        ...(grant === null ? {} : { grant }),
        ...(unassigned ? { unassigned: true } : {}),
        ...(coverage ? { coverage } : {}),
        ...(deviceCounts ? { deviceCounts: true } : {}),
        ...(devicePresence === null ? {} : { devicePresence }),
      }
    }

    return grant === null
      ? transact(readPage)
      : withActiveGrant({ grant, device, generation, siteId, team }, readPage)
  }
}
