import { createHash, randomBytes } from 'node:crypto'
import { fail, isDeviceId } from './validation.mjs'

function exactObject(value, keys) {
  return value !== null && typeof value === 'object' &&
    [Object.prototype, null].includes(Object.getPrototypeOf(value)) &&
    Reflect.ownKeys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key))
}

function isHexDigest(value) {
  return typeof value === 'string' && value.length === 64 && /^[0-9a-f]{64}$/.test(value)
}

export function validEnrollmentCandidates(value, plannedAssets) {
  if (value === undefined) return true
  if (!Array.isArray(value)) return false
  if (value.length === 0) return true
  if (!Array.isArray(plannedAssets)) return false
  const plannedIds = new Set(plannedAssets.map(asset => asset?.id))
  const ids = new Set()
  const fingerprints = new Set()
  for (const candidate of value) {
    if (!exactObject(candidate, ['id', 'spkiSha256'])) return false
    const { id, spkiSha256 } = candidate
    if (!isDeviceId(id) || !plannedIds.has(id) || !isHexDigest(spkiSha256) ||
        ids.has(id) || fingerprints.has(spkiSha256)) return false
    ids.add(id)
    fingerprints.add(spkiSha256)
  }
  return true
}

function auditWriter(db, organizationId) {
  const insert = db.prepare(`
    INSERT INTO enrollment_review_audit
      (organization_id, id, site_id, spki_sha256, action, actor, recorded_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `)
  return (candidate, action, actor, now) => {
    insert.run(organizationId, candidate.id, candidate.site_id, candidate.spki_sha256, action, actor, now)
  }
}

export function reconcileEnrollmentReviews(db, organizationId, plannedAssets, candidates) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS enrollment_review (
      id TEXT PRIMARY KEY,
      site_id TEXT NOT NULL,
      name TEXT NOT NULL,
      spki_sha256 TEXT NOT NULL,
      binding TEXT NOT NULL,
      approved_by TEXT,
      approved_at TEXT
    ) STRICT;
    CREATE TABLE IF NOT EXISTS enrollment_review_audit (
      ordinal INTEGER PRIMARY KEY,
      organization_id TEXT NOT NULL,
      id TEXT NOT NULL,
      site_id TEXT NOT NULL,
      spki_sha256 TEXT NOT NULL,
      action TEXT NOT NULL CHECK (action IN ('approve', 'revoke', 'invalidate')),
      actor TEXT NOT NULL,
      recorded_at TEXT NOT NULL
    ) STRICT;
    CREATE UNIQUE INDEX IF NOT EXISTS enrollment_review_revocation
      ON enrollment_review_audit (organization_id, spki_sha256) WHERE action = 'revoke';
  `)
  const assets = new Map(plannedAssets.map(asset => [asset.id, asset]))
  const fingerprints = new Map(candidates.map(candidate => [candidate.id, candidate.spkiSha256]))
  const bindings = new Map()
  const remove = db.prepare('DELETE FROM enrollment_review WHERE id = ?')
  const audit = auditWriter(db, organizationId)
  const now = new Date().toISOString()
  for (const saved of db.prepare('SELECT * FROM enrollment_review').all()) {
    const asset = assets.get(saved.id)
    if (asset?.site === saved.site_id && asset.name === saved.name &&
        fingerprints.get(saved.id) === saved.spki_sha256) {
      bindings.set(saved.id, saved.binding)
      continue
    }
    if (saved.approved_by !== null) audit(saved, 'invalidate', 'system', now)
    remove.run(saved.id)
  }

  const insert = db.prepare(`
    INSERT INTO enrollment_review (id, site_id, name, spki_sha256, binding) VALUES (?, ?, ?, ?, ?)
  `)
  for (const [id, fingerprint] of fingerprints) {
    if (bindings.has(id)) continue
    const { site, name } = assets.get(id)
    const binding = randomBytes(32).toString('hex')
    insert.run(id, site, name, fingerprint, binding)
    bindings.set(id, binding)
  }
  return bindings
}

function reviewState(saved, revoked) {
  return revoked ? 'revoked' : saved.approved_by === null ? 'pending' : 'approved'
}

function project(saved, organizationId, revocation) {
  const state = reviewState(saved, Boolean(revocation))
  const revision = createHash('sha256').update(JSON.stringify([saved.binding, state])).digest('hex')
  return {
    id: saved.id,
    organizationId,
    siteId: saved.site_id,
    spkiSha256: saved.spki_sha256,
    revision,
    state,
    actor: revocation?.actor ?? saved.approved_by,
    changedAt: revocation?.recorded_at ?? saved.approved_at,
  }
}

export function createEnrollmentReviewReader(db, organizationId, bindings, candidates) {
  const fingerprints = new Map(candidates.map(({ id, spkiSha256 }) => [id, spkiSha256]))
  const findMany = db.prepare(`
    SELECT review.id, review.site_id, review.name, review.spki_sha256, review.binding,
      review.approved_by, revocation.ordinal IS NOT NULL AS revoked
    FROM json_each(?) AS target
    JOIN enrollment_review AS review ON review.id = target.value
    LEFT JOIN enrollment_review_audit AS revocation ON revocation.organization_id = ?
      AND revocation.spki_sha256 = review.spki_sha256 AND revocation.action = 'revoke'
  `)
  return assets => {
    const configured = assets.filter(({ id }) => fingerprints.has(id))
    if (configured.length === 0) return new Map()
    const rows = new Map(findMany.all(JSON.stringify(configured.map(({ id }) => id)), organizationId)
      .map(saved => [saved.id, saved]))
    return new Map(configured.map(({ id, site, name }) => {
      const saved = rows.get(id)
      if (!saved || saved.binding !== bindings.get(id) || saved.site_id !== site ||
          saved.name !== name || saved.spki_sha256 !== fingerprints.get(id)) {
        fail(409, 'stale-enrollment-review')
      }
      return [id, { binding: saved.binding, state: reviewState(saved, saved.revoked) }]
    }))
  }
}

export function createEnrollmentReview(db, organizationId, bindings, plannedAssets) {
  const sites = new Map(plannedAssets.map(asset => [asset.id, asset.site]))
  const find = db.prepare('SELECT * FROM enrollment_review WHERE id = ?')
  const findRevocation = db.prepare(`
    SELECT actor, recorded_at FROM enrollment_review_audit
    WHERE organization_id = ? AND spki_sha256 = ? AND action = 'revoke'
  `)
  const update = db.prepare('UPDATE enrollment_review SET approved_by = ?, approved_at = ? WHERE id = ?')
  const audit = auditWriter(db, organizationId)

  return ({ configured, admin, allowed }, id, body) => {
    if (!admin) fail(403, 'forbidden')
    if (!bindings.has(id) || !allowed.has(sites.get(id))) fail(404, 'not-found')
    const saved = find.get(id)
    if (saved?.binding !== bindings.get(id)) fail(409, 'stale-enrollment-review')

    const revocation = findRevocation.get(organizationId, saved.spki_sha256)
    const current = project(saved, organizationId, revocation)
    if (body === undefined) return current
    if (!exactObject(body, ['action', 'revision', 'spkiSha256']) ||
        !['approve', 'revoke'].includes(body.action) ||
        !isHexDigest(body.revision) || !isHexDigest(body.spkiSha256)) {
      fail(400, 'invalid-enrollment-review')
    }

    const approving = body.action === 'approve'
    if (body.revision !== current.revision || body.spkiSha256 !== current.spkiSha256 ||
        current.state !== (approving ? 'pending' : 'approved')) {
      fail(409, 'stale-enrollment-review')
    }

    const actor = configured.id
    const now = new Date().toISOString()
    saved.approved_by = approving ? actor : null
    saved.approved_at = approving ? now : null
    update.run(saved.approved_by, saved.approved_at, id)
    audit(saved, body.action, actor, now)
    return project(saved, organizationId, approving ? null : { actor, recorded_at: now })
  }
}
