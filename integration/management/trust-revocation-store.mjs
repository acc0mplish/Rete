import { statSync } from 'node:fs'
import { resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { validKeyId } from './registry/trust-rollout-config.mjs'
import { isDeviceId } from './registry/validation.mjs'

const identities = new WeakMap()

function storageId(db) {
  const path = db.location()
  if (!path) throw new Error('Missing trust ledger location')
  const file = statSync(path, { bigint: true })
  if (!file.isFile() || file.ino === 0n) throw new Error('Unknown trust ledger identity')
  return [file.dev, file.ino].join('/')
}

export function independentLedgers(candidate, trusted) {
  const left = identities.get(candidate)
  const right = identities.get(trusted)
  return !!left && !!right && left.id !== right.id &&
    storageId(left.db) === left.id && storageId(right.db) === right.id
}

const organizationPattern = /^[A-Za-z0-9_-]{1,64}(?![\s\S])/
const positive = value => Number.isSafeInteger(value) && value > 0

function exactFields(value, fields) {
  return value !== null && typeof value === 'object' &&
    [Object.prototype, null].includes(Object.getPrototypeOf(value)) &&
    Reflect.ownKeys(value).length === fields.length &&
    fields.every(field => Object.hasOwn(value, field))
}

export function parseTrustRevocation(value) {
  if (!exactFields(value, ['organizationId', 'revision', 'revokedKeyId'])) return
  const { organizationId, revision, revokedKeyId } = value
  if (typeof organizationId !== 'string' || !organizationPattern.test(organizationId) ||
      !positive(revision) || !validKeyId(revokedKeyId)) return
  return Object.freeze({ organizationId, revision, revokedKeyId })
}

export function parseHostConfirmation(value) {
  if (!exactFields(value, ['organizationId', 'deviceId', 'generation', 'revision'])) return
  const { organizationId, deviceId, generation, revision } = value
  if (typeof organizationId !== 'string' || !organizationPattern.test(organizationId) ||
      !isDeviceId(deviceId) || !positive(generation) || !positive(revision)) return
  return Object.freeze({ organizationId, deviceId, generation, revision })
}

const schema = `
  CREATE TABLE trust_revocation_organization (
    singleton INTEGER PRIMARY KEY CHECK (singleton = 1), organization_id TEXT NOT NULL
  ) STRICT;
  CREATE TABLE trust_revocation (
    revision INTEGER PRIMARY KEY CHECK (revision > 0), revoked_key_id TEXT NOT NULL UNIQUE
  ) STRICT;
  CREATE TABLE trust_host_termination (
    device_id TEXT NOT NULL, generation INTEGER NOT NULL CHECK (generation > 0),
    revision INTEGER NOT NULL CHECK (revision > 0), revoked_key_id TEXT NOT NULL,
    PRIMARY KEY (device_id, generation, revision)
  ) STRICT;
  CREATE TRIGGER trust_revocation_no_update BEFORE UPDATE ON trust_revocation BEGIN SELECT RAISE(ABORT, 'Trust revocation is append-only'); END;
  CREATE TRIGGER trust_revocation_no_delete BEFORE DELETE ON trust_revocation BEGIN SELECT RAISE(ABORT, 'Trust revocation is append-only'); END;
  CREATE TRIGGER trust_revocation_no_replace BEFORE INSERT ON trust_revocation WHEN EXISTS (SELECT 1 FROM trust_revocation WHERE revision = NEW.revision) BEGIN SELECT RAISE(ABORT, 'Trust revocation is append-only'); END;
  CREATE TRIGGER trust_host_termination_no_update BEFORE UPDATE ON trust_host_termination BEGIN SELECT RAISE(ABORT, 'Host termination is append-only'); END;
  CREATE TRIGGER trust_host_termination_no_delete BEFORE DELETE ON trust_host_termination BEGIN SELECT RAISE(ABORT, 'Host termination is append-only'); END;
  CREATE TRIGGER trust_host_termination_no_replace BEFORE INSERT ON trust_host_termination WHEN EXISTS (SELECT 1 FROM trust_host_termination WHERE device_id = NEW.device_id AND generation = NEW.generation AND revision = NEW.revision) BEGIN SELECT RAISE(ABORT, 'Host termination is append-only'); END;
  CREATE TRIGGER trust_revocation_org_no_update BEFORE UPDATE ON trust_revocation_organization BEGIN SELECT RAISE(ABORT, 'Trust revocation organization is immutable'); END;
  CREATE TRIGGER trust_revocation_org_no_delete BEFORE DELETE ON trust_revocation_organization BEGIN SELECT RAISE(ABORT, 'Trust revocation organization is immutable'); END;
  CREATE TRIGGER trust_revocation_org_no_replace BEFORE INSERT ON trust_revocation_organization WHEN EXISTS (SELECT 1 FROM trust_revocation_organization) BEGIN SELECT RAISE(ABORT, 'Trust revocation organization is immutable'); END;
`

function transact(db, operation) {
  db.exec('BEGIN IMMEDIATE')
  try {
    const result = operation()
    db.exec('COMMIT')
    return result
  } catch (error) {
    if (db.isTransaction) db.exec('ROLLBACK')
    throw error
  }
}

export function openTrustRevocationStore(path, organizationId) {
  if (typeof path !== 'string' || !path.trim() || path.includes('\0') ||
      path === ':memory:' || path.startsWith('file:') ||
      typeof organizationId !== 'string' || !organizationPattern.test(organizationId)) {
    throw new Error('Invalid trust revocation store configuration')
  }
  const db = new DatabaseSync(resolve(path))
  try {
    const id = storageId(db)
    const tables = ['trust_host_termination', 'trust_revocation', 'trust_revocation_organization']
    transact(db, () => {
      const existing = db.prepare("SELECT name, type FROM sqlite_schema WHERE type IN ('table', 'view')").all()
      if (existing.length === 0) {
        db.exec(schema)
        db.prepare('INSERT INTO trust_revocation_organization VALUES (1, ?)').run(organizationId)
      } else if (existing.length !== tables.length || existing.some(({ type }) => type !== 'table') ||
          !tables.every(name => existing.some(row => row.name === name))) {
        throw new Error('Invalid trust revocation store schema')
      }
      const organizations = db.prepare('SELECT singleton, organization_id FROM trust_revocation_organization').all()
      if (organizations.length !== 1 || organizations[0].singleton !== 1 ||
          organizations[0].organization_id !== organizationId) {
        throw new Error('Trust revocation organization mismatch')
      }
      db.exec(`
        CREATE TRIGGER IF NOT EXISTS trust_revocation_no_key_replace BEFORE INSERT ON trust_revocation
        WHEN EXISTS (SELECT 1 FROM trust_revocation WHERE revoked_key_id = NEW.revoked_key_id)
        BEGIN SELECT RAISE(ABORT, 'Trust revocation is append-only'); END;
        CREATE TRIGGER IF NOT EXISTS trust_host_termination_no_rowid_replace BEFORE INSERT ON trust_host_termination
        WHEN EXISTS (SELECT 1 FROM trust_host_termination WHERE rowid = NEW.rowid)
        BEGIN SELECT RAISE(ABORT, 'Host termination is append-only'); END;
      `)
    })
    const listRevocations = db.prepare('SELECT revision, revoked_key_id FROM trust_revocation ORDER BY revision')
    const insertRevocation = db.prepare('INSERT INTO trust_revocation (revision, revoked_key_id) VALUES (?, ?)')
    const findTermination = db.prepare(`
      SELECT revoked_key_id FROM trust_host_termination
      WHERE device_id = ? AND generation = ? AND revision = ?
    `)
    const insertTermination = db.prepare(`
      INSERT INTO trust_host_termination (device_id, generation, revision, revoked_key_id)
      VALUES (?, ?, ?, ?)
    `)
    const listTerminations = db.prepare(`
      SELECT device_id, generation, revision, revoked_key_id
      FROM trust_host_termination ORDER BY device_id, generation, revision
    `)

    function revocations() {
      let previousRevision = 0
      const keys = new Set()
      const rows = listRevocations.all().map(row => {
        const record = parseTrustRevocation({
          organizationId, revision: row.revision, revokedKeyId: row.revoked_key_id,
        })
        if (!record || record.revision <= previousRevision || keys.has(record.revokedKeyId)) {
          throw new Error('Invalid stored trust revocation')
        }
        previousRevision = record.revision
        keys.add(record.revokedKeyId)
        return record
      })
      return Object.freeze(rows)
    }

    const latest = () => revocations().at(-1)
    function confirmations() {
      const records = new Map(revocations().map(record => [record.revision, record]))
      const rows = listTerminations.all().map(row => {
        const record = parseHostConfirmation({
          organizationId, deviceId: row.device_id, generation: row.generation, revision: row.revision,
        })
        if (!record || records.get(row.revision)?.revokedKeyId !== row.revoked_key_id) {
          throw new Error('Invalid stored host termination')
        }
        return record
      })
      return Object.freeze(rows)
    }
    function record(value) {
      const next = parseTrustRevocation(value)
      if (!next || next.organizationId !== organizationId) throw new Error('Invalid trust revocation')
      return transact(db, () => {
        const saved = revocations()
        const previous = saved.at(-1)
        if (previous && next.revision < previous.revision) throw new Error('Trust revocation rollback')
        if (previous?.revision === next.revision) {
          if (previous.revokedKeyId !== next.revokedKeyId) throw new Error('Divergent trust revocation')
          return false
        }
        if (saved.some(item => item.revokedKeyId === next.revokedKeyId)) {
          throw new Error('Duplicate revoked key')
        }
        if (insertRevocation.run(next.revision, next.revokedKeyId).changes !== 1) {
          throw new Error('Trust revocation append failed')
        }
        const stored = latest()
        if (stored?.revision !== next.revision || stored.revokedKeyId !== next.revokedKeyId) {
          throw new Error('Trust revocation append failed')
        }
        return true
      })
    }
    function confirm(value, expectedKey, verifyHistory) {
      const next = parseHostConfirmation(value)
      if (!next || next.organizationId !== organizationId) throw new Error('Invalid host confirmation')
      return transact(db, () => {
        const saved = revocations()
        const revocation = saved.at(-1)
        if (expectedKey !== undefined &&
            (revocation?.revision !== next.revision || revocation.revokedKeyId !== expectedKey)) return null
        if (revocation?.revision !== next.revision) throw new Error('Unknown trust revocation')
        verifyHistory?.(saved)
        const existing = findTermination.get(next.deviceId, next.generation, next.revision)
        if (existing) {
          if (existing.revoked_key_id !== revocation.revokedKeyId) throw new Error('Divergent host termination')
          return false
        }
        const inserted = insertTermination.run(
          next.deviceId, next.generation, next.revision, revocation.revokedKeyId,
        )
        const stored = findTermination.get(next.deviceId, next.generation, next.revision)
        if (inserted.changes !== 1 || stored?.revoked_key_id !== revocation.revokedKeyId)
          throw new Error('Host termination append failed')
        return true
      })
    }
    const store = Object.freeze({ organizationId, record, confirm, latest, revocations, confirmations, close: () => db.close() })
    identities.set(store, { id, db })
    return store
  } catch (error) {
    db.close()
    throw error
  }
}
