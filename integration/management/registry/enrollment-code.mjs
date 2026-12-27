import { createHash, createPublicKey, randomBytes, timingSafeEqual, verify } from 'node:crypto'
import { actorHash } from './receipts.mjs'
import { fail, isDeviceId } from './validation.mjs'

const lifetimeMs = 600_000
const issueFields = ['revision', 'verifiedAt']
const checkFields = ['id', 'organizationId', 'siteId', 'revision', 'code', 'publicKey', 'signature']
const nonempty = value => typeof value === 'string' && value.trim() !== ''
const hex = (value, length) => typeof value === 'string' && value.length === length && /^[0-9a-f]+$/.test(value)

function exactObject(value, fields) {
  return value !== null && typeof value === 'object' &&
    [Object.prototype, null].includes(Object.getPrototypeOf(value)) &&
    Reflect.ownKeys(value).length === fields.length && fields.every(field => Object.hasOwn(value, field))
}

function decode(value, size) {
  if (typeof value !== 'string' || value.length !== Math.ceil(size * 4 / 3) ||
      !/^[A-Za-z0-9_-]+$/.test(value)) return null
  const bytes = Buffer.from(value, 'base64url')
  return bytes.length === size && bytes.toString('base64url') === value ? bytes : null
}

function parseCheck(body) {
  if (!exactObject(body, checkFields) || !isDeviceId(body.id) ||
      !nonempty(body.organizationId) || !nonempty(body.siteId) ||
      !hex(body.revision, 64) || !hex(body.code, 32)) return null
  const spki = decode(body.publicKey, 44)
  const signature = decode(body.signature, 64)
  if (!spki || !signature) return null
  try {
    const key = createPublicKey({ key: spki, format: 'der', type: 'spki' })
    return key.asymmetricKeyType === 'ed25519' && key.export({ format: 'der', type: 'spki' }).equals(spki)
      ? { key, spki, signature } : null
  } catch {
    return null
  }
}

const iso = time => new Date(time).toISOString()
const sha256 = value => createHash('sha256').update(value).digest()
const message = ({ organizationId, siteId, id, revision, code }) =>
  ['rete-development-enrollment-code-v1', organizationId, siteId, id, revision, code]
const digest = (body, fingerprint) => sha256(JSON.stringify([...message(body), fingerprint]))

function prepareSchema(db) {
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
}

function configure(db, enabled, admins) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS enrollment_code_config (
      singleton INTEGER PRIMARY KEY CHECK (singleton = 1), fingerprint TEXT NOT NULL, generation TEXT NOT NULL
    ) STRICT
  `)
  const fingerprint = sha256(JSON.stringify([enabled, [...admins.keys()].sort()])).toString('hex')
  const saved = db.prepare('SELECT * FROM enrollment_code_config WHERE singleton = 1').get()
  if (saved?.fingerprint === fingerprint && hex(saved.generation, 64)) return saved.generation
  const generation = randomBytes(32).toString('hex')
  db.prepare('INSERT OR REPLACE INTO enrollment_code_config VALUES (1, ?, ?)').run(fingerprint, generation)
  return generation
}

export function createEnrollmentCode(options) {
  return options.transact(() => initializeEnrollmentCode(options))
}

function initializeEnrollmentCode({ db, enabled, members, reviewEnrollment, transact, scope }) {
  const admins = new Map([...members.values()].filter(member => member.role === 'admin')
    .map(member => [actorHash(member), scope(member)]))
  const generation = configure(db, enabled, admins)
  if (!enabled) {
    if (db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'enrollment_code'").get()) {
      db.exec('UPDATE enrollment_code SET digest = NULL WHERE digest IS NOT NULL')
    }
    const disabled = () => fail(404, 'not-found')
    return { enrollmentCodesCurrent: () => false, issueEnrollmentCode: disabled, checkEnrollmentCode: disabled }
  }

  prepareSchema(db)
  const config = db.prepare('SELECT generation FROM enrollment_code_config WHERE singleton = 1')
  const enrollmentCodesCurrent = () => config.get()?.generation === generation
  function requireCurrentConfig() {
    if (!enrollmentCodesCurrent()) fail(404, 'not-found')
  }
  const findProof = db.prepare('SELECT revision, verified_at FROM enrollment_proof WHERE id = ? AND actor_hash = ?')
  const findActive = db.prepare('SELECT * FROM enrollment_code WHERE id = ? AND digest IS NOT NULL')
  const invalidate = db.prepare('UPDATE enrollment_code SET digest = NULL WHERE id = ? AND digest IS NOT NULL')
  const expire = db.prepare('UPDATE enrollment_code SET digest = NULL WHERE digest IS NOT NULL AND expires_at <= ?')
  const currentClock = db.prepare('SELECT observed_at FROM enrollment_code_clock WHERE singleton = 1')
  const saveClock = db.prepare(`
    INSERT INTO enrollment_code_clock VALUES (1, ?) ON CONFLICT (singleton) DO UPDATE SET observed_at = excluded.observed_at
  `)
  const exists = db.prepare('SELECT 1 FROM enrollment_code WHERE id = ? AND actor_hash = ? AND revision = ? AND verified_at = ?')
  const insert = db.prepare(`
    INSERT INTO enrollment_code (id, actor_hash, revision, verified_at, organization_id, site_id,
      spki_sha256, digest, issued_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `)
  const audit = db.prepare(`
    INSERT INTO enrollment_code_audit (organization_id, site_id, id, actor_hash, result, recorded_at) VALUES (?, ?, ?, ?, ?, ?)
  `)

  function observe(now) {
    if (now < (currentClock.get()?.observed_at ?? now)) {
      db.exec('UPDATE enrollment_code SET digest = NULL WHERE digest IS NOT NULL')
      return false
    }
    saveClock.run(now)
    expire.run(now)
    return true
  }

  function readReview(access, id) {
    try {
      return reviewEnrollment(access, id)
    } catch (error) {
      if (error.status === 409 && error.code === 'stale-enrollment-review') return null
      throw error
    }
  }

  function current(saved) {
    const access = admins.get(saved.actor_hash)
    if (!access) return false
    let review
    try {
      review = readReview(access, saved.id)
    } catch (error) {
      if (error.status === 404 && error.code === 'not-found') return false
      throw error
    }
    const proof = findProof.get(saved.id, saved.actor_hash)
    return review?.state === 'approved' && review.organizationId === saved.organization_id &&
      review.siteId === saved.site_id && review.revision === saved.revision &&
      review.spkiSha256 === saved.spki_sha256 && proof?.revision === saved.revision &&
      proof.verified_at === saved.verified_at
  }

  observe(Date.now())
  for (const saved of db.prepare('SELECT * FROM enrollment_code WHERE digest IS NOT NULL').all()) {
    if (!current(saved)) invalidate.run(saved.id)
  }

  function record(result, now, review = null, actor = null) {
    audit.run(review?.organizationId ?? null, review?.siteId ?? null, review?.id ?? null, actor, result, iso(now))
  }

  function issueEnrollmentCode(member, id, body) {
    const access = scope(member)
    if (!access.admin) fail(403, 'forbidden')
    const actor = actorHash(access.configured)
    const result = transact(() => {
      requireCurrentConfig()
      const now = Date.now()
      const forward = observe(now)
      const verified = exactObject(body, issueFields) && typeof body.verifiedAt === 'string'
        ? Date.parse(body.verifiedAt) : NaN
      if (!Number.isFinite(verified) || iso(verified) !== body.verifiedAt || !hex(body.revision, 64)) {
        record('failed', now, null, actor)
        return false
      }
      let review
      try {
        review = readReview(access, id)
      } catch (error) {
        if (error.status !== 404 || error.code !== 'not-found') throw error
        record('failed', now, null, actor)
        return undefined
      }
      const proof = findProof.get(id, actor)
      const { revision, verifiedAt } = body
      if (!forward || review?.state !== 'approved' || review.revision !== revision ||
          proof?.revision !== revision || proof.verified_at !== verifiedAt ||
          now < verified || now - verified >= lifetimeMs || exists.get(id, actor, revision, verifiedAt)) {
        record('failed', now, review, actor)
        return null
      }
      const { organizationId, siteId, spkiSha256 } = review
      const code = randomBytes(16).toString('hex')
      const expires = now + lifetimeMs
      const response = { id, organizationId, siteId, revision, verifiedAt, code, issuedAt: iso(now), expiresAt: iso(expires) }
      invalidate.run(id)
      insert.run(id, actor, revision, verifiedAt, organizationId, siteId, spkiSha256, digest(response, spkiSha256), now, expires)
      record('issued', now, review, actor)
      return response
    })
    if (result === undefined) fail(404, 'not-found')
    if (result === false) fail(400, 'invalid-enrollment-code')
    if (result === null) fail(409, 'stale-enrollment-code')
    return result
  }

  function checkEnrollmentCode(body) {
    const parsed = parseCheck(body)
    const result = transact(() => {
      requireCurrentConfig()
      const now = Date.now()
      const forward = observe(now)
      const saved = parsed && findActive.get(body.id)
      if (!forward || !saved || now < saved.issued_at || !current(saved) ||
          !timingSafeEqual(saved.digest, digest(body, saved.spki_sha256)) ||
          sha256(parsed.spki).toString('hex') !== saved.spki_sha256 ||
          !verify(null, Buffer.from(JSON.stringify(message(body)), 'utf8'), parsed.key, parsed.signature)) {
        record('failed', now)
        return false
      }
      invalidate.run(saved.id)
      record('consumed', now, body, saved.actor_hash)
      return true
    })
    if (!parsed) fail(400, 'invalid-enrollment-code')
    if (!result) fail(403, 'forbidden')
    return { consumed: true }
  }

  return { enrollmentCodesCurrent, issueEnrollmentCode, checkEnrollmentCode }
}
