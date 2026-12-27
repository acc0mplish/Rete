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

function stateAt(saved, verified, now) {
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

export function createCodeStatus({ db, scope, transact, readReview, findProof, requireCurrentConfig, clockForward }) {
  const find = db.prepare(`
    SELECT * FROM enrollment_code WHERE id = ? AND actor_hash = ? AND revision = ? AND verified_at = ?
  `)
  const audit = db.prepare(`
    INSERT INTO enrollment_code_status_audit (organization_id, site_id, id, actor_hash, recorded_at)
    VALUES (?, ?, ?, ?, ?)
  `)

  return (member, id) => transact(() => {
    requireCurrentConfig()
    const access = scope(member)
    if (!access.admin) fail(403, 'forbidden')
    if (!isDeviceId(id)) fail(404, 'not-found')
    const actor = actorHash(access.configured)
    const review = readReview(access, id)
    const proof = findProof.get(id, actor)
    if (review?.state !== 'approved' || proof?.revision !== review.revision ||
        proof.verified_at === null) fail(404, 'not-found')

    const { organizationId, siteId, revision, spkiSha256 } = review
    const verifiedAt = proof.verified_at
    const saved = find.get(id, actor, revision, verifiedAt)
    if (saved && (saved.detached !== 0 || saved.organization_id !== organizationId ||
        saved.site_id !== siteId || saved.spki_sha256 !== spkiSha256)) fail(404, 'not-found')

    const now = Date.now()
    const verified = Date.parse(verifiedAt)
    if (!Number.isFinite(verified) || iso(verified) !== verifiedAt || verified > now ||
        !clockForward(now)) fail(503, 'unavailable')
    const state = stateAt(saved, verified, now)
    const asOf = iso(now)
    if (audit.run(organizationId, siteId, id, actor, asOf).changes !== 1) fail(503, 'unavailable')
    return {
      scopeRevision: access.revision, id, organizationId, siteId, revision, verifiedAt, asOf, state,
      issuedAt: saved ? iso(saved.issued_at) : null,
      expiresAt: saved ? iso(saved.expires_at) : null,
      consumedAt: saved?.consumed_at == null ? null : iso(saved.consumed_at),
    }
  })
}
