import { statSync } from 'node:fs'
import { prepareExpiryEvidence } from './device-audit-expiry-evidence.mjs'
import { prepareDeviceAuditRead } from './registry/device-audit-read.mjs'
import {
  auditConflict, initialAuditHead, validateAuditCheckpoint,
} from './registry/device-audit-checkpoint.mjs'
import { prepareDeviceAuditRetention } from './registry/device-audit-retention.mjs'
import { fail, isDeviceId } from './registry/validation.mjs'

const initial = { next: 1, head: initialAuditHead }

function requireSeparateDatabases(db, collectorDb) {
  if (db === collectorDb) fail(400, 'invalid-audit')
  const localPath = db.location()
  const collectorPath = collectorDb.location()
  if (!localPath || !collectorPath) return

  const local = statSync(localPath, { bigint: true })
  const collector = statSync(collectorPath, { bigint: true })
  if (local.dev === collector.dev && local.ino === collector.ino) fail(400, 'invalid-audit')
}

function withStorage(operation) {
  try {
    return operation()
  } catch (error) {
    if ([400, 409, 503].includes(error?.status)) throw error
    fail(503, 'unavailable')
  }
}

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

function scopeKey(scope) {
  const { organization, id, generation } = scope ?? {}
  if (typeof organization !== 'string' || organization.length === 0 ||
      !isDeviceId(id) || !Number.isSafeInteger(generation) || generation < 1) {
    fail(400, 'invalid-audit')
  }
  return { organization, id, generation }
}

export function createDeviceAuditCheckpoints(db, collectorDb, { now = Date.now } = {}) {
  return withStorage(() => {
    requireSeparateDatabases(db, collectorDb)
    const collectorTables = `
      SELECT count(*) AS count FROM main.sqlite_schema
      WHERE type = 'table'
        AND name IN ('device_audit_records', 'device_audit_tips', 'device_audit_anchors')
    `
    // Require an initialized collector so opening its verifier does not migrate it.
    if (db.prepare(collectorTables).get().count !== 0 ||
        collectorDb.prepare(collectorTables).get().count !== 3 ||
        !collectorDb.prepare("SELECT 1 FROM pragma_table_info('device_audit_records', 'main') WHERE name = 'received_at'")
          .get()) fail(400, 'invalid-audit')
    const read = prepareDeviceAuditRead(collectorDb)
    const expireRows = prepareDeviceAuditRetention(collectorDb, read, now)
    transact(db, () => db.exec(`
      CREATE TABLE IF NOT EXISTS main.device_audit_checkpoints (
        organization TEXT NOT NULL,
        id TEXT NOT NULL,
        generation INTEGER NOT NULL CHECK (generation >= 1),
        next INTEGER NOT NULL CHECK (next >= 1),
        head TEXT NOT NULL CHECK (length(head) = 64 AND head NOT GLOB '*[^0-9a-f]*'),
        PRIMARY KEY (organization, id, generation, next)
      ) STRICT, WITHOUT ROWID;
      CREATE TRIGGER IF NOT EXISTS main.device_audit_checkpoints_no_update
      BEFORE UPDATE ON device_audit_checkpoints
      BEGIN SELECT RAISE(ABORT, 'checkpoint is immutable'); END;
      CREATE TRIGGER IF NOT EXISTS main.device_audit_checkpoints_no_delete
      BEFORE DELETE ON device_audit_checkpoints
      BEGIN SELECT RAISE(ABORT, 'checkpoint is immutable'); END;
      CREATE TRIGGER IF NOT EXISTS main.device_audit_checkpoints_monotonic
      BEFORE INSERT ON device_audit_checkpoints
      WHEN EXISTS (
        SELECT 1 FROM device_audit_checkpoints
        WHERE organization = NEW.organization AND id = NEW.id
          AND generation = NEW.generation AND next >= NEW.next
      )
      BEGIN SELECT RAISE(ABORT, 'checkpoint must advance'); END;
    `))
    const evidence = transact(db, () => prepareExpiryEvidence(db))
    const latest = db.prepare(`
      SELECT next, head FROM main.device_audit_checkpoints
      WHERE organization = $organization AND id = $id AND generation = $generation
      ORDER BY next DESC LIMIT 1
    `)
    const append = db.prepare(`
      INSERT INTO main.device_audit_checkpoints (organization, id, generation, next, head)
      VALUES ($organization, $id, $generation, $next, $head)
    `)
    const totalChanges = db.prepare('SELECT total_changes() AS count')

    return {
      record(scope) {
        const key = scopeKey(scope)
        return withStorage(() => transact(db, () => {
          if (collectorDb.isTransaction) fail(503, 'unavailable')
          const saved = latest.get(key)
          const known = saved ? { ...saved } : initial
          const snapshot = read(key, known)
          evidence.verify(key, snapshot, known)
          const { next, head, anchor } = snapshot
          const current = { next, head }
          validateAuditCheckpoint(current)
          if (current.next < known.next ||
              (current.next === known.next && current.head !== known.head)) auditConflict()
          if (saved && current.next === known.next) return current

          evidence.bind(key, snapshot, anchor.next, next)
          const before = totalChanges.get().count
          const inserted = append.run({ ...key, ...current })
          const persisted = latest.get(key)
          if (inserted.changes !== 1 || totalChanges.get().count - before !== 1 ||
              persisted?.next !== current.next || persisted.head !== current.head) {
            fail(503, 'unavailable')
          }
          return current
        }))
      },

      expire(scope, policy) {
        const key = scopeKey(scope)
        const days = policy?.days
        return withStorage(() => {
          // Persist intent before the collector commits. Any interruption between
          // commits blocks this scope until independently reconciled.
          const result = transact(collectorDb, () => transact(db, () => {
            const checkpoint = latest.get(key)
            if (!checkpoint) auditConflict()
            const outcome = expireRows(key, days, checkpoint, (current, anchor) => {
              evidence.verify(key, current, checkpoint)
              if (anchor.next > current.anchor.next) {
                evidence.bind(key, current, anchor.next, checkpoint.next)
              }
            })
            if (outcome.expired) evidence.stage(key, outcome.anchor)
            return outcome
          }))
          if (result.expired) transact(db, () => evidence.confirm(key, result.anchor))
          return result
        })
      },
    }
  })
}
