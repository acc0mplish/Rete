import { randomBytes } from 'node:crypto'
import { actorHash } from './receipts.mjs'
import { fail } from './validation.mjs'

const reasons = new Set(['identity', 'approval', 'network', 'installation', 'other'])
const retries = new Set(['blocked', 'ready', 'scheduled'])
const token = () => randomBytes(32).toString('hex')
const isToken = value => typeof value === 'string' && value.length === 64 && /^[0-9a-f]+$/.test(value)

function validValues(reason, retry) {
  return (reason === null && retry === null) || (reasons.has(reason) && retries.has(retry))
}

function validateCommand(body) {
  if (!body || typeof body !== 'object' ||
      ![Object.prototype, null].includes(Object.getPrototypeOf(body)) ||
      Reflect.ownKeys(body).length !== 3 ||
      !['revision', 'reason', 'retry'].every(key => Object.hasOwn(body, key)) ||
      !isToken(body.revision) || !validValues(body.reason, body.retry)) {
    fail(400, 'invalid-enrollment-exception')
  }
}

function validateState(saved) {
  const { binding, revision, reason, retry, owner_id: ownerId, owner_hash: ownerHash,
    changed_at: changedAt } = saved
  const timestamp = Date.parse(changedAt)
  const validOwner = reason === null
    ? ownerId === null && ownerHash === null && changedAt === null
    : typeof ownerId === 'string' && ownerId.length > 0 && isToken(ownerHash) &&
      Number.isFinite(timestamp) && new Date(timestamp).toISOString() === changedAt
  if (!isToken(binding) || !isToken(revision) || !validValues(reason, retry) || !validOwner) {
    fail(503, 'unavailable')
  }
}

function requireWrite(result) {
  if (result.changes !== 1) fail(503, 'unavailable')
}

function auditWriter(db) {
  const insert = db.prepare(`
    INSERT INTO enrollment_exception_audit
      (id, actor, action, recorded_at, binding, reason, retry, owner_id, owner_hash,
        previous_owner_id, previous_owner_hash)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `)
  return (saved, action, actor, now, previous = saved) => {
    requireWrite(insert.run(saved.id, actor, action, now, saved.binding, saved.reason,
      saved.retry, saved.owner_id, saved.owner_hash, previous.owner_id, previous.owner_hash))
  }
}

function stateWriter(db) {
  const update = db.prepare(`
    UPDATE enrollment_exception
    SET revision = ?, reason = ?, retry = ?, owner_id = ?, owner_hash = ?, changed_at = ?
    WHERE id = ? AND binding = ? AND revision = ?
  `)
  return (saved, reason, retry, ownerId, ownerHash, changedAt) => {
    const revision = token()
    requireWrite(update.run(revision, reason, retry, ownerId, ownerHash, changedAt,
      saved.id, saved.binding, saved.revision))
    return { ...saved, revision, reason, retry, owner_id: ownerId, owner_hash: ownerHash,
      changed_at: changedAt }
  }
}

export function reconcileEnrollmentExceptions(db, organizationId, plannedAssets, candidates, members) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS enrollment_exception_admin (
      id TEXT PRIMARY KEY,
      actor_hash TEXT NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS enrollment_exception (
      id TEXT PRIMARY KEY,
      organization_id TEXT NOT NULL,
      site_id TEXT NOT NULL,
      name TEXT NOT NULL,
      spki_sha256 TEXT,
      binding TEXT NOT NULL,
      revision TEXT NOT NULL,
      reason TEXT,
      retry TEXT,
      owner_id TEXT,
      owner_hash TEXT,
      changed_at TEXT
    ) STRICT;
    CREATE TABLE IF NOT EXISTS enrollment_exception_audit (
      ordinal INTEGER PRIMARY KEY,
      id TEXT NOT NULL,
      actor TEXT NOT NULL,
      action TEXT NOT NULL CHECK (action IN ('read', 'save', 'clear', 'invalidate')),
      recorded_at TEXT NOT NULL,
      binding TEXT NOT NULL,
      reason TEXT,
      retry TEXT,
      owner_id TEXT,
      owner_hash TEXT,
      previous_owner_id TEXT,
      previous_owner_hash TEXT
    ) STRICT;
  `)
  const admins = new Map([...members.values()].filter(member => member.role === 'admin')
    .map(member => [member.id, actorHash(member)]))
  const { count } = db.prepare('SELECT count(*) AS count FROM enrollment_exception_admin').get()
  if (db.prepare('DELETE FROM enrollment_exception_admin').run().changes !== count) {
    fail(503, 'unavailable')
  }
  const insertAdmin = db.prepare('INSERT INTO enrollment_exception_admin VALUES (?, ?)')
  for (const [id, hash] of admins) requireWrite(insertAdmin.run(id, hash))

  const fingerprints = new Map(candidates.map(({ id, spkiSha256 }) => [id, spkiSha256]))
  const assets = new Map(plannedAssets.map(asset => [
    asset.id, { ...asset, fingerprint: fingerprints.get(asset.id) ?? null },
  ]))
  const bindings = new Map()
  const audit = auditWriter(db)
  const write = stateWriter(db)
  const remove = db.prepare('DELETE FROM enrollment_exception WHERE id = ?')
  const now = new Date().toISOString()
  for (const saved of db.prepare('SELECT * FROM enrollment_exception').all()) {
    const asset = assets.get(saved.id)
    if (asset && saved.organization_id === organizationId && asset.site === saved.site_id &&
        asset.name === saved.name && asset.fingerprint === saved.spki_sha256) {
      validateState(saved)
      if (saved.owner_id !== null && admins.get(saved.owner_id) !== saved.owner_hash) {
        audit(saved, 'invalidate', 'system', now)
        write(saved, null, null, null, null, null)
      }
      bindings.set(saved.id, { ...asset, binding: saved.binding })
    } else {
      if (saved.reason !== null) audit(saved, 'invalidate', 'system', now)
      requireWrite(remove.run(saved.id))
    }
  }
  const insert = db.prepare(`
    INSERT INTO enrollment_exception (id, organization_id, site_id, name, spki_sha256, binding, revision)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `)
  for (const [id, asset] of assets) {
    if (bindings.has(id)) continue
    const binding = token()
    requireWrite(insert.run(id, organizationId, asset.site, asset.name, asset.fingerprint, binding, token()))
    bindings.set(id, { ...asset, binding })
  }
  return bindings
}

export function createEnrollmentException(db, organizationId, bindings) {
  const find = db.prepare('SELECT * FROM enrollment_exception WHERE id = ?')
  const findAdmin = db.prepare('SELECT actor_hash FROM enrollment_exception_admin WHERE id = ?')
  const findInstallation = db.prepare('SELECT 1 FROM installation WHERE id = ?')
  const audit = auditWriter(db)
  const write = stateWriter(db)
  const isCurrentAdmin = (id, hash) => findAdmin.get(id)?.actor_hash === hash

  function supported({ configured, admin, allowed }) {
    if (!admin || !isCurrentAdmin(configured.id, actorHash(configured))) return false
    for (const [id, asset] of bindings) {
      if (allowed.has(asset.site) && find.get(id)?.binding === asset.binding) return true
    }
    return false
  }

  function access({ configured, admin, allowed, revision }, id, body) {
    const actor = actorHash(configured)
    if (!admin || !isCurrentAdmin(configured.id, actor)) fail(403, 'forbidden')
    const asset = bindings.get(id)
    if (!asset || !allowed.has(asset.site) || findInstallation.get(id)) fail(404, 'not-found')
    let saved = find.get(id)
    if (!saved) fail(404, 'not-found')
    validateState(saved)
    if (saved.binding !== asset.binding) fail(409, 'stale-enrollment-exception')
    if (saved.organization_id !== organizationId || saved.site_id !== asset.site ||
        saved.name !== asset.name || saved.spki_sha256 !== asset.fingerprint ||
        (saved.owner_id !== null && !isCurrentAdmin(saved.owner_id, saved.owner_hash))) {
      fail(503, 'unavailable')
    }

    const now = new Date().toISOString()
    if (body === undefined) {
      audit(saved, 'read', actor, now)
    } else {
      validateCommand(body)
      const clearing = body.reason === null
      if (body.revision !== saved.revision || (clearing && saved.reason === null)) {
        fail(409, 'stale-enrollment-exception')
      }
      const previous = saved
      saved = clearing
        ? write(saved, null, null, null, null, null)
        : write(saved, body.reason, body.retry, configured.id, actor, now)
      audit(clearing ? previous : saved, clearing ? 'clear' : 'save', actor, now, previous)
    }
    return {
      scopeRevision: revision,
      id: saved.id,
      siteId: saved.site_id,
      revision: saved.revision,
      reason: saved.reason,
      retry: saved.retry,
      ownerId: saved.owner_id,
      changedAt: saved.changed_at,
    }
  }

  return { access, supported }
}
