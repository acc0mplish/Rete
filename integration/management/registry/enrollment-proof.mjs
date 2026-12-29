import { createHash, createPublicKey, randomBytes, verify } from 'node:crypto'
import { actorHash } from './receipts.mjs'
import { fail } from './validation.mjs'

const lifetimeMs = 9 * 60_000
const hexDigest = value => typeof value === 'string' && value.length === 64 && /^[0-9a-f]+$/.test(value)

function decode(value, size) {
  if (typeof value !== 'string' || value.length !== Math.ceil(size * 4 / 3) ||
      !/^[A-Za-z0-9_-]+$/.test(value)) return null
  const bytes = Buffer.from(value, 'base64url')
  return bytes.length === size && bytes.toString('base64url') === value ? bytes : null
}

function parseCommand(body) {
  if (body !== null && typeof body === 'object' &&
      [Object.prototype, null].includes(Object.getPrototypeOf(body)) && hexDigest(body.revision)) {
    const keys = Reflect.ownKeys(body)
    if (keys.length === 2 && ['action', 'revision'].every(key => Object.hasOwn(body, key)) &&
        body.action === 'challenge') return { action: body.action, revision: body.revision }

    if (keys.length === 5 && ['action', 'revision', 'nonce', 'publicKey', 'signature']
      .every(key => Object.hasOwn(body, key)) && body.action === 'verify' && hexDigest(body.nonce)) {
      const publicKey = decode(body.publicKey, 44)
      const signature = decode(body.signature, 64)
      if (publicKey && signature) return { action: body.action, revision: body.revision,
        nonce: body.nonce, publicKey, signature }
    }
  }
  fail(400, 'invalid-enrollment-proof')
}

function signatureMatches(command, review, expiresAt) {
  const { publicKey, signature, nonce } = command
  const { organizationId, siteId, id, revision, spkiSha256 } = review
  try {
    const key = createPublicKey({ key: publicKey, format: 'der', type: 'spki' })
    if (key.asymmetricKeyType !== 'ed25519' || !key.export({ format: 'der', type: 'spki' }).equals(publicKey) ||
        createHash('sha256').update(publicKey).digest('hex') !== spkiSha256) return false
    const message = JSON.stringify(['rete-enrollment-proof-v1', organizationId, siteId, id, revision, nonce, expiresAt])
    return verify(null, Buffer.from(message, 'utf8'), key, signature)
  } catch {
    return false
  }
}

export function reconcileEnrollmentProof(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS enrollment_proof (
      id TEXT NOT NULL,
      actor_hash TEXT NOT NULL,
      revision TEXT NOT NULL,
      nonce TEXT,
      issued_at TEXT,
      expires_at TEXT,
      verified_at TEXT,
      PRIMARY KEY (id, actor_hash)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS enrollment_proof_audit (
      organization_id TEXT NOT NULL,
      id TEXT NOT NULL,
      site_id TEXT NOT NULL,
      actor_hash TEXT NOT NULL,
      result TEXT NOT NULL CHECK (result IN ('issued', 'verified', 'failed')),
      recorded_at TEXT NOT NULL
    ) STRICT;
    CREATE TRIGGER IF NOT EXISTS enrollment_proof_candidate_deleted
    AFTER DELETE ON enrollment_review BEGIN
      DELETE FROM enrollment_proof WHERE id = OLD.id;
    END;
    CREATE TRIGGER IF NOT EXISTS enrollment_proof_candidate_changed
    AFTER UPDATE ON enrollment_review
    WHEN OLD.id IS NOT NEW.id OR OLD.binding IS NOT NEW.binding OR OLD.site_id IS NOT NEW.site_id
      OR OLD.name IS NOT NEW.name OR OLD.spki_sha256 IS NOT NEW.spki_sha256
      OR OLD.approved_by IS NOT NEW.approved_by OR OLD.approved_at IS NOT NEW.approved_at
    BEGIN
      DELETE FROM enrollment_proof WHERE id = OLD.id;
    END;
  `)
}

export function createEnrollmentProof(db, reviewEnrollment, transact, scope) {
  const find = db.prepare('SELECT * FROM enrollment_proof WHERE id = ? AND actor_hash = ?')
  const remove = db.prepare('DELETE FROM enrollment_proof WHERE id = ? AND actor_hash = ?')
  const save = db.prepare(`
    INSERT INTO enrollment_proof (id, actor_hash, revision, nonce, issued_at, expires_at, verified_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (id, actor_hash) DO UPDATE SET revision = excluded.revision, nonce = excluded.nonce,
      issued_at = excluded.issued_at, expires_at = excluded.expires_at, verified_at = excluded.verified_at
  `)
  const audit = db.prepare(`
    INSERT INTO enrollment_proof_audit (organization_id, id, site_id, actor_hash, result, recorded_at)
    VALUES (?, ?, ?, ?, ?, ?)
  `)

  function execute(member, id, body) {
    const access = scope(member)
    if (!access.admin) fail(403, 'forbidden')
    const command = body === undefined ? null : parseCommand(body)
    let review
    try {
      review = reviewEnrollment(access, id)
    } catch (error) {
      if (error.status === 409 && error.code === 'stale-enrollment-review') return null
      throw error
    }
    if (review.state !== 'approved') return null

    const { organizationId, siteId, revision } = review
    const actor = actorHash(access.configured)
    const now = new Date().toISOString()
    const response = (state, nonce = null, expiresAt = null, verifiedAt = null) =>
      ({ id, organizationId, siteId, revision, state, nonce, expiresAt, verifiedAt })
    let saved = find.get(id, actor)
    if (saved && (saved.revision !== revision ||
        (saved.nonce !== null && (now < saved.issued_at || now >= saved.expires_at)))) {
      remove.run(id, actor)
      saved = null
    }

    if (!command) {
      if (saved?.nonce) return response('pending', saved.nonce, saved.expires_at)
      if (saved?.verified_at) return response('verified', null, null, saved.verified_at)
      return response('none')
    }
    if (command.action === 'challenge') {
      if (command.revision !== revision) return null
      const nonce = randomBytes(32).toString('hex')
      const expiresAt = new Date(Date.parse(now) + lifetimeMs).toISOString()
      save.run(id, actor, revision, nonce, now, expiresAt, null)
      audit.run(organizationId, id, siteId, actor, 'issued', now)
      return response('pending', nonce, expiresAt)
    }

    const currentQuestion = command.revision === revision && saved?.nonce === command.nonce
    if (currentQuestion) remove.run(id, actor)
    const verified = currentQuestion && signatureMatches(command, review, saved.expires_at)
    if (verified) save.run(id, actor, revision, null, null, null, now)
    audit.run(organizationId, id, siteId, actor, verified ? 'verified' : 'failed', now)
    return verified ? response('verified', null, null, now) : null
  }

  return (member, id, body) => {
    const result = transact(() => execute(member, id, body))
    if (result === null) fail(409, 'stale-enrollment-proof')
    return result
  }
}
