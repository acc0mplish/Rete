import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto'
import { fail } from './registry/validation.mjs'

export function retentionTransaction(db, operation) {
  if (db.isTransaction) fail(503, 'unavailable')
  db.exec('BEGIN IMMEDIATE')
  try {
    const value = operation()
    db.exec('COMMIT')
    return value
  } catch (error) {
    if (db.isTransaction) db.exec('ROLLBACK')
    throw error
  }
}

export function prepareRetentionReviews(ledger, key) {
  if (!Buffer.isBuffer(key) || key.length !== 32) fail(400, 'invalid-audit')
  const secret = Buffer.from(key)
  const seal = (domain, value) => createHmac('sha256', secret)
    .update(JSON.stringify([domain, value])).digest('hex')
  ledger.exec(`
    CREATE TABLE IF NOT EXISTS main.audit_retention_reviews (
      token TEXT NOT NULL, phase TEXT NOT NULL CHECK (phase IN ('review', 'intent', 'outcome')),
      scope TEXT NOT NULL, payload TEXT NOT NULL, tag TEXT NOT NULL,
      PRIMARY KEY (token, phase)
    ) STRICT, WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS main.audit_retention_scope
      ON audit_retention_reviews (scope, phase);
    CREATE TRIGGER IF NOT EXISTS main.audit_retention_no_update
      BEFORE UPDATE ON audit_retention_reviews BEGIN SELECT RAISE(ABORT, 'immutable review'); END;
    CREATE TRIGGER IF NOT EXISTS main.audit_retention_no_delete
      BEFORE DELETE ON audit_retention_reviews BEGIN SELECT RAISE(ABORT, 'immutable review'); END;
    CREATE TRIGGER IF NOT EXISTS main.audit_retention_no_replace
      BEFORE INSERT ON audit_retention_reviews WHEN EXISTS (
        SELECT 1 FROM audit_retention_reviews WHERE token = NEW.token AND phase = NEW.phase
      ) BEGIN SELECT RAISE(ABORT, 'immutable review'); END;
  `)
  const get = ledger.prepare(`
    SELECT scope, payload, tag FROM main.audit_retention_reviews WHERE token = ? AND phase = ?
  `)
  const insert = ledger.prepare('INSERT INTO main.audit_retention_reviews VALUES (?, ?, ?, ?, ?)')
  const pending = ledger.prepare(`
    SELECT 1 FROM main.audit_retention_reviews AS intent
    WHERE scope = ? AND phase = 'intent' AND token != ? AND NOT EXISTS (
      SELECT 1 FROM main.audit_retention_reviews WHERE token = intent.token AND phase = 'outcome'
    ) LIMIT 1
  `)

  function load(token, phase, scope) {
    const row = get.get(token, phase)
    if (!row) return null
    const tag = seal('journal', [token, phase, row.scope, row.payload])
    if (!/^[0-9a-f]{64}$/.test(row.tag) ||
        !timingSafeEqual(Buffer.from(tag, 'hex'), Buffer.from(row.tag, 'hex'))) {
      fail(409, 'audit-conflict')
    }
    if (row.scope !== scope) fail(403, 'denied')
    return JSON.parse(row.payload)
  }

  function save(token, phase, scope, value) {
    const payload = JSON.stringify(value)
    const tag = seal('journal', [token, phase, scope, payload])
    if (insert.run(token, phase, scope, payload, tag).changes !== 1 ||
        JSON.stringify(load(token, phase, scope)) !== payload) fail(503, 'unavailable')
  }

  return {
    scope: scope => seal('scope', scope),
    binding: value => seal('authority', value),
    snapshot: value => seal('snapshot', value),
    approve(scope, binding) {
      const token = randomUUID()
      retentionTransaction(ledger, () => save(token, 'review', scope, binding))
      return token
    },
    load, save,
    requireIdle(scope, token) {
      if (pending.get(scope, token)) fail(503, 'unavailable')
    },
  }
}
