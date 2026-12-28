import { actorHash } from './receipts.mjs'
import { fail, isDeviceId } from './validation.mjs'

export const lifetimeMs = 600_000
export const iso = time => new Date(time).toISOString()

export function prepareSchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS enrollment_code (
      id TEXT NOT NULL, actor_hash TEXT NOT NULL, revision TEXT NOT NULL, verified_at TEXT NOT NULL,
      organization_id TEXT NOT NULL, site_id TEXT NOT NULL, spki_sha256 TEXT NOT NULL,
      digest BLOB, issued_at INTEGER NOT NULL, expires_at INTEGER NOT NULL,
      UNIQUE (id, actor_hash, revision, verified_at)
    ) STRICT;
    CREATE UNIQUE INDEX IF NOT EXISTS enrollment_code_active
      ON enrollment_code (id) WHERE digest IS NOT NULL;
    CREATE TABLE IF NOT EXISTS enrollment_code_clock (
      singleton INTEGER PRIMARY KEY CHECK (singleton = 1), observed_at INTEGER NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS enrollment_code_audit (
      organization_id TEXT, site_id TEXT, id TEXT, actor_hash TEXT,
      result TEXT NOT NULL CHECK (result IN ('issued', 'consumed', 'failed')), recorded_at TEXT NOT NULL
    ) STRICT;
    CREATE TRIGGER IF NOT EXISTS enrollment_code_proof_deleted
    AFTER DELETE ON enrollment_proof BEGIN
      UPDATE enrollment_code SET digest = NULL WHERE id = OLD.id AND actor_hash = OLD.actor_hash AND digest IS NOT NULL;
    END;
    CREATE TRIGGER IF NOT EXISTS enrollment_code_proof_changed
    AFTER UPDATE ON enrollment_proof
    WHEN NEW.verified_at IS NOT OLD.verified_at OR NEW.revision IS NOT OLD.revision OR NEW.nonce IS NOT OLD.nonce
    BEGIN
      UPDATE enrollment_code SET digest = NULL WHERE id = OLD.id AND actor_hash = OLD.actor_hash AND digest IS NOT NULL;
    END;
  `)
  const columns = db.prepare('PRAGMA table_info(enrollment_code)').all()
  if (!columns.some(column => column.name === 'consumed_at')) {
    db.exec('ALTER TABLE enrollment_code ADD COLUMN consumed_at INTEGER')
  }
  if (!columns.some(column => column.name === 'detached')) {
    db.exec(`
      ALTER TABLE enrollment_code ADD COLUMN detached INTEGER NOT NULL DEFAULT 0;
      UPDATE enrollment_code AS code SET detached = 1
      WHERE (
        SELECT COUNT(*) FROM enrollment_proof_audit AS evidence
        WHERE evidence.result = 'verified' AND evidence.actor_hash = code.actor_hash
          AND evidence.id = code.id AND evidence.organization_id = code.organization_id
          AND evidence.site_id = code.site_id AND evidence.recorded_at = code.verified_at
      ) <> 1;
    `)
  }
  db.exec(`
    CREATE TABLE IF NOT EXISTS enrollment_code_status_audit (
      organization_id TEXT NOT NULL, site_id TEXT NOT NULL, id TEXT NOT NULL,
      actor_hash TEXT NOT NULL, recorded_at TEXT NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS enrollment_code_status_audit_clock
      ON enrollment_code_status_audit (recorded_at);
    CREATE TRIGGER IF NOT EXISTS enrollment_code_status_proof_deleted
    AFTER DELETE ON enrollment_proof BEGIN
      UPDATE enrollment_code SET detached = 1
      WHERE id = OLD.id AND actor_hash = OLD.actor_hash AND detached = 0;
    END;
    CREATE TRIGGER IF NOT EXISTS enrollment_code_status_proof_changed
    AFTER UPDATE ON enrollment_proof
    WHEN NEW.id IS NOT OLD.id OR NEW.actor_hash IS NOT OLD.actor_hash
      OR NEW.verified_at IS NOT OLD.verified_at OR NEW.revision IS NOT OLD.revision
      OR NEW.nonce IS NOT OLD.nonce OR NEW.issued_at IS NOT OLD.issued_at OR NEW.expires_at IS NOT OLD.expires_at
    BEGIN
      UPDATE enrollment_code SET detached = 1
      WHERE id = OLD.id AND actor_hash = OLD.actor_hash AND detached = 0;
    END;
  `)
}

export function createCodeClock(db) {
  const observed = db.prepare('SELECT observed_at FROM enrollment_code_clock WHERE singleton = 1')
  const latest = db.prepare('SELECT MAX(recorded_at) AS recorded_at FROM enrollment_code_status_audit')
  return now => {
    const auditTime = latest.get().recorded_at
    const auditMs = auditTime === null ? now : Date.parse(auditTime)
    return now >= (observed.get()?.observed_at ?? now) && now >= auditMs
  }
}

export function stateAt(saved, verified, now) {
  if (!saved) return 'none'
  const { issued_at: issued, expires_at: expires, consumed_at: consumed, digest } = saved
  if (!Number.isSafeInteger(issued) || !Number.isSafeInteger(expires) ||
      issued < verified || issued >= verified + lifetimeMs || issued > now ||
      expires !== issued + lifetimeMs ||
      (digest !== null && (!(digest instanceof Uint8Array) || digest.byteLength !== 32))) fail(503, 'unavailable')
  if (consumed !== null) {
    if (digest !== null || !Number.isSafeInteger(consumed) ||
        consumed < issued || consumed >= expires || consumed > now) fail(503, 'unavailable')
    return 'consumed'
  }
  if (now >= expires) return 'elapsed'
  return digest === null ? 'inactive' : 'pending'
}

export function verificationTime(verifiedAt, now) {
  const verified = Date.parse(verifiedAt)
  if (!Number.isFinite(verified) || iso(verified) !== verifiedAt || verified > now) fail(503, 'unavailable')
  return verified
}

function matchesReview(saved, review) {
  return saved.organization_id === review.organizationId && saved.site_id === review.siteId &&
    saved.spki_sha256 === review.spkiSha256
}

export function createCodeReaders({
  db, scope, transact, readReview, findProof, requireCurrentConfig, clockForward,
  organizationId, plannedAssets, readEnrollmentReviews,
}) {
  const assets = new Map(plannedAssets.map(asset => [asset.id, asset]))
  const find = db.prepare(`
    SELECT * FROM enrollment_code WHERE id = ? AND actor_hash = ? AND revision = ? AND verified_at = ?
  `)
  const audit = db.prepare(`
    INSERT INTO enrollment_code_status_audit (organization_id, site_id, id, actor_hash, recorded_at)
    VALUES (?, ?, ?, ?, ?)
  `)
  const totalChanges = db.prepare('SELECT total_changes() AS count')
  const readAudit = db.prepare(`
    SELECT organization_id, site_id, id, actor_hash, recorded_at
    FROM enrollment_code_status_audit WHERE rowid = ?
  `)

  function transactRead(operation) {
    try {
      return transact(operation)
    } catch (error) {
      if (error.code?.startsWith('ERR_SQLITE') || error.code === 'ERR_OUT_OF_RANGE') fail(503, 'unavailable')
      throw error
    }
  }

  const enrollmentCodeStatus = (member, id) => transactRead(() => {
    requireCurrentConfig()
    const access = scope(member)
    if (!access.admin) fail(403, 'forbidden')
    if (!isDeviceId(id)) fail(404, 'not-found')
    const actor = actorHash(access.configured)
    const review = readReview(access, id)
    const proof = findProof.get(id, actor)
    if (review?.state !== 'approved' || review.organizationId !== organizationId ||
        proof?.revision !== review.revision ||
        proof.verified_at === null) fail(404, 'not-found')

    const { siteId, revision } = review
    const verifiedAt = proof.verified_at
    const saved = find.get(id, actor, revision, verifiedAt)
    if (saved && (saved.detached !== 0 || !matchesReview(saved, review))) fail(404, 'not-found')

    const now = Date.now()
    const verified = verificationTime(verifiedAt, now)
    if (!clockForward(now)) fail(503, 'unavailable')
    const state = stateAt(saved, verified, now)
    const asOf = iso(now)
    auditSummary([{ id, siteId }], review.organizationId, actor, asOf)
    return {
      scopeRevision: access.revision, id, organizationId, siteId, revision, verifiedAt, asOf, state,
      issuedAt: saved ? iso(saved.issued_at) : null,
      expiresAt: saved ? iso(saved.expires_at) : null,
      consumedAt: saved?.consumed_at == null ? null : iso(saved.consumed_at),
    }
  })

  function approvedReviews(access, ids) {
    const candidates = ids.map(id => {
      const asset = assets.get(id)
      if (!asset || !access.allowed.has(asset.site)) fail(404, 'not-found')
      return asset
    })
    let current
    try {
      current = readEnrollmentReviews(candidates)
    } catch (error) {
      if (error.status === 409 && error.code === 'stale-enrollment-review') fail(404, 'not-found')
      throw error
    }
    return candidates.map(({ id, site }) => {
      if (current.get(id)?.state !== 'approved') fail(404, 'not-found')
      const review = readReview(access, id)
      if (review?.state !== 'approved' || review.organizationId !== organizationId ||
          review.siteId !== site) fail(404, 'not-found')
      return review
    })
  }

  function summaryState(review, actor, now) {
    const { id, revision } = review
    const proof = findProof.get(id, actor)
    if (proof?.revision !== revision || proof.verified_at === null) return 'unavailable'
    const verified = verificationTime(proof.verified_at, now)
    const saved = find.get(id, actor, revision, proof.verified_at)
    if (saved?.detached === 1) return 'unavailable'
    if (saved && saved.detached !== 0) fail(503, 'unavailable')
    if (saved && !matchesReview(saved, review)) fail(404, 'not-found')
    return stateAt(saved, verified, now)
  }

  function auditSummary(items, expectedOrganizationId, actor, asOf) {
    const before = totalChanges.get().count
    const rowids = items.map(({ id, siteId }) => {
      const result = audit.run(expectedOrganizationId, siteId, id, actor, asOf)
      if (result.changes !== 1) fail(503, 'unavailable')
      return result.lastInsertRowid
    })
    if (totalChanges.get().count - before !== items.length ||
        new Set(rowids).size !== items.length) fail(503, 'unavailable')
    for (const [index, { id, siteId }] of items.entries()) {
      const saved = readAudit.get(rowids[index])
      if (saved?.organization_id !== expectedOrganizationId || saved.site_id !== siteId ||
          saved.id !== id || saved.actor_hash !== actor || saved.recorded_at !== asOf) fail(503, 'unavailable')
    }
  }

  const enrollmentCodeSummary = (member, ids) => transactRead(() => {
    requireCurrentConfig()
    const access = scope(member)
    if (!access.admin) fail(403, 'forbidden')
    if (!Array.isArray(ids) || ids.length < 1 || ids.length > 20 ||
        ![...ids].every(isDeviceId) || new Set(ids).size !== ids.length) fail(400, 'invalid-enrollment-code')
    const reviews = approvedReviews(access, ids)
    const now = Date.now()
    if (!clockForward(now)) fail(503, 'unavailable')
    const asOf = iso(now)
    const actor = actorHash(access.configured)
    const items = reviews.map(review => ({
      id: review.id, siteId: review.siteId, state: summaryState(review, actor, now),
    }))
    auditSummary(items, organizationId, actor, asOf)
    return { scopeRevision: access.revision, organizationId, asOf, items }
  })

  return { enrollmentCodeStatus, enrollmentCodeSummary }
}
