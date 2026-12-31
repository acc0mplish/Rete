import { createHash, randomUUID } from 'node:crypto'
import { prepareAccessAudit } from './access-audit.mjs'
import { actorHash, isOperationId } from './receipts.mjs'
import { fail, isDeviceId } from './validation.mjs'
import { isDirectoryDeleted } from './team-directory.mjs'

const capacity = 100
const lifetime = 60 * 60_000
const isRevision = value => typeof value === 'string' && value.length === 64 && /^[0-9a-f]{64}$/.test(value)
const stale = () => fail(409, 'stale-team-book')

function validateCommand(body) {
  if (body === null || typeof body !== 'object' ||
      ![Object.prototype, null].includes(Object.getPrototypeOf(body))) fail(400, 'invalid-query')
  const { action, revision, id, teamId, editVersion, grantId } = body
  const common = ['action', 'revision']
  const keys = action === 'share' ? [...common, 'id', 'teamId', 'editVersion'] : [...common, 'grantId']
  if (Reflect.ownKeys(body).length !== keys.length || !keys.every(key => Object.hasOwn(body, key)) ||
      !isRevision(revision) ||
      (action === 'share' ? !isDeviceId(id) || !isDeviceId(teamId) || !isRevision(editVersion)
        : action !== 'revoke' || !isOperationId(grantId))) fail(400, 'invalid-query')
}

export function reconcileTeamBook(db) {
  db.exec(`
    CREATE TEMP TABLE team_book_grant (
      grant_id TEXT PRIMARY KEY,
      team_id TEXT NOT NULL,
      id TEXT NOT NULL,
      site_id TEXT NOT NULL,
      generation INTEGER NOT NULL,
      fingerprint TEXT NOT NULL,
      binding TEXT NOT NULL,
      edit_version TEXT NOT NULL,
      expires_at_ms INTEGER NOT NULL,
      monotonic_deadline REAL NOT NULL,
      clock_epoch INTEGER NOT NULL,
      UNIQUE (team_id, id)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS team_book_audit (
      organization_id TEXT NOT NULL,
      actor_hash TEXT NOT NULL,
      action TEXT NOT NULL CHECK (action IN ('read', 'share', 'revoke')),
      recorded_at TEXT NOT NULL,
      id TEXT,
      team_id TEXT,
      site_id TEXT,
      generation INTEGER,
      expires_at TEXT,
      grant_id TEXT,
      returned_count INTEGER CHECK (returned_count BETWEEN 0 AND 100)
    ) STRICT;
  `)
}

function requireWrite(result, operation) {
  if (result.changes !== 1) throw new Error(`team book ${operation} failed`)
}

export function createTeamBook({
  db, organizationId, startup, memberTeams, scope, transact, findBound, inScope, assignments, allSites,
  readScopedDevices,
}) {
  const { catalog, membership } = memberTeams
  const labels = new Map(catalog.map(({ id, label }) => [id, label]))
  const grants = db.prepare('SELECT * FROM temp.team_book_grant ORDER BY grant_id COLLATE BINARY')
  const remove = db.prepare('DELETE FROM temp.team_book_grant WHERE grant_id = ?')
  const insert = db.prepare(`
    INSERT INTO temp.team_book_grant (grant_id, team_id, id, site_id, generation, fingerprint,
      binding, edit_version, expires_at_ms, monotonic_deadline, clock_epoch)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `)
  const audit = prepareAccessAudit(db, 'team_book_audit')
  let sequence = 0n
  let lastWall = -Infinity
  let clockEpoch = 0
  // An observed invalidation survives rollback, including an audit failure.
  const invalidated = new Set()
  const revisionFor = (rows, ordinal) => createHash('sha256').update(JSON.stringify([
    startup, ordinal.toString(), rows.map(row => row.grant_id),
  ])).digest('hex')

  function isCurrent(grant) {
    const saved = findBound.get(grant.id)
    return saved && inScope(saved, allSites) && saved.site === grant.site_id &&
      saved.generation === grant.generation && saved.fingerprint === grant.fingerprint &&
      saved.binding === grant.binding && !isDirectoryDeleted(db, saved) &&
      assignments.project(saved.id, true).editVersion === grant.edit_version
  }

  const expiry = row => new Date(row.expires_at_ms).toISOString()

  function activeSnapshot(onActive) {
    const monotonic = performance.now()
    const now = Date.now()
    if (now < lastWall) clockEpoch++
    lastWall = now
    const asOf = new Date(now).toISOString()
    const active = []
    for (const grant of grants.all()) {
      if (invalidated.has(grant.grant_id) || grant.clock_epoch !== clockEpoch ||
          now >= grant.expires_at_ms || monotonic >= grant.monotonic_deadline || !isCurrent(grant)) {
        invalidated.add(grant.grant_id)
      } else {
        active.push(grant)
        onActive?.(grant)
      }
    }
    for (const grantId of invalidated) requireWrite(remove.run(grantId), 'pruning')
    return { active, now, monotonic, asOf }
  }

  function transactWithPruning(operation) {
    const result = transact(operation)
    invalidated.clear()
    return result
  }

  function withActiveGrant({ grant, device, generation, siteId, team }, operation) {
    return transactWithPruning(() => {
      const { active } = activeSnapshot()
      if (!active.some(row => row.grant_id === grant && row.id === device &&
          row.generation === generation && row.site_id === siteId && row.team_id === team)) {
        fail(404, 'not-found')
      }
      return operation()
    })
  }

  function withShareCounts(operation) {
    return transactWithPruning(() => operation((siteId, targets) => {
      const counts = new Map(targets.map(({ id }) => [id, 0]))
      const { asOf } = activeSnapshot(({ id, site_id: site }) => {
        if (site === siteId && counts.has(id)) counts.set(id, counts.get(id) + 1)
      })
      return { asOf, counts }
    }))
  }

  function teamBook(member, body, includeCoverage = false) {
    const access = scope(member)
    if (includeCoverage === true && body !== undefined) fail(400, 'invalid-query')
    if ((body !== undefined || includeCoverage === true) && !access.admin) fail(403, 'forbidden')
    const { page, nextSequence } = transactWithPruning(() => {
      const { active, now, monotonic, asOf } = activeSnapshot()

      let changed
      let ordinal = sequence
      if (body !== undefined) {
        validateCommand(body)
        if (body.revision !== revisionFor(active, sequence)) stale()
        if (body.action === 'share') {
          const saved = findBound.get(body.id)
          if (!saved || !inScope(saved, access.allowed)) fail(404, 'not-found')
          if (isDirectoryDeleted(db, saved)) stale()
          if (!labels.has(body.teamId) || active.length >= capacity ||
              active.some(row => row.team_id === body.teamId && row.id === body.id) ||
              assignments.project(saved.id, true).editVersion !== body.editVersion) stale()
          changed = {
            grant_id: randomUUID(), team_id: body.teamId, id: saved.id,
            site_id: saved.site, generation: saved.generation, expires_at_ms: now + lifetime,
          }
          requireWrite(insert.run(changed.grant_id, changed.team_id, changed.id, changed.site_id,
            changed.generation, saved.fingerprint, saved.binding, body.editVersion,
            changed.expires_at_ms, monotonic + lifetime, clockEpoch), 'insertion')
        } else {
          changed = active.find(row => row.grant_id === body.grantId)
          if (!changed) stale()
          requireWrite(remove.run(changed.grant_id), 'revocation')
        }
        ordinal++
      }

      const rows = changed ? grants.all() : active
      const teamIds = membership.get(access.configured.id) ?? []
      const items = rows.filter(row => access.allowed.has(row.site_id) &&
        (access.admin || teamIds.includes(row.team_id))).map(row => ({
        grantId: row.grant_id, teamId: row.team_id, teamLabel: labels.get(row.team_id),
        id: row.id, siteId: row.site_id, generation: row.generation, expiresAt: expiry(row),
      }))
      let coverage
      if (includeCoverage === true) {
        const registered = new Map(readScopedDevices(access.allowed).map(saved => [saved.id, saved]))
        const shared = new Set()
        for (const { id, siteId, generation } of items) {
          const saved = registered.get(id)
          if (!saved || saved.site !== siteId || saved.generation !== generation) {
            throw new Error('team book coverage mismatch')
          }
          shared.add(id)
        }
        coverage = { registered: registered.size, shared: shared.size, unshared: registered.size - shared.size }
      }
      if (!audit.write(organizationId, actorHash(access.configured), body?.action ?? 'read', asOf,
        changed?.id ?? null, changed?.team_id ?? null, changed?.site_id ?? null, changed?.generation ?? null,
        changed ? expiry(changed) : null, changed?.grant_id ?? null, changed ? null : items.length)) {
        throw new Error('team book audit insertion failed')
      }
      return {
        page: {
          scopeRevision: access.revision, asOf, revision: access.admin ? revisionFor(rows, ordinal) : null,
          teams: access.admin ? catalog.map(team => ({ ...team })) : [], items,
          ...(coverage && { coverage }),
        },
        nextSequence: ordinal,
      }
    })
    sequence = nextSequence
    return page
  }
  return { teamBook, withShareCounts, withActiveGrant }
}
