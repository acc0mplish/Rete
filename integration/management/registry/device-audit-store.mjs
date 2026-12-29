import { auditConflict, initialAuditHead, maxAuditRecords, validateAuditCheckpoint } from './device-audit-checkpoint.mjs'
import { encodeDeviceAuditRecord, prepareDeviceAuditRead } from './device-audit-read.mjs'
import { validateDeviceAuditRecord } from './device-audit-record.mjs'
import { prepareDeviceAuditRetention, prepareRetentionSchema, readAuditClock } from './device-audit-retention.mjs'
import { fail, isDeviceId } from './validation.mjs'

function validateScope(scope) {
  if (typeof scope?.organization !== 'string' || scope.organization.length === 0 ||
      !isDeviceId(scope.id) || !Number.isSafeInteger(scope.generation) || scope.generation < 1) {
    fail(400, 'invalid-audit')
  }
  return { organization: scope.organization, id: scope.id, generation: scope.generation }
}

function validateBatch(scope, body) {
  if (body === null || typeof body !== 'object' ||
      ![Object.prototype, null].includes(Object.getPrototypeOf(body)) ||
      Reflect.ownKeys(body).length !== 4 ||
      !['id', 'generation', 'first', 'records'].every(field => Object.hasOwn(body, field)) ||
      body.id !== scope.id || body.generation !== scope.generation ||
      !Number.isSafeInteger(body.first) || body.first < 1 ||
      !Array.isArray(body.records) || body.records.length < 1 || body.records.length > 32 ||
      !Number.isSafeInteger(body.first + body.records.length)) {
    fail(400, 'invalid-audit')
  }
  const records = []
  for (let index = 0; index < body.records.length; index++) {
    if (!Object.hasOwn(body.records, index)) fail(400, 'invalid-audit')
    records.push(validateDeviceAuditRecord(body.records[index]))
  }
  return records
}

// The trusted anchor commits to every link in the expired prefix.
function validateExpiredPrefix(first, records, anchor) {
  const count = anchor.next - first
  if (count > records.length) auditConflict()
  let head = records[0].previous
  if ((first === 1) !== (head === initialAuditHead)) auditConflict()
  for (const record of records.slice(0, count)) {
    if (record.previous !== head) auditConflict()
    head = record.hash
  }
  if (head !== anchor.head) auditConflict()
  return count
}

function withStorage(operation) {
  try {
    return operation()
  } catch (error) {
    if ([400, 409, 503].includes(error?.status)) throw error
    fail(503, 'unavailable')
  }
}

export function createDeviceAuditStore(db, { now = Date.now } = {}) {
  const { read, expire, insert, saveTip, totalChanges, hasRecord, hasTip } = withStorage(() => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS device_audit_records (
        organization TEXT NOT NULL,
        id TEXT NOT NULL,
        generation INTEGER NOT NULL,
        sequence INTEGER NOT NULL CHECK (sequence >= 1),
        record TEXT NOT NULL,
        PRIMARY KEY (organization, id, generation, sequence)
      ) STRICT, WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS device_audit_tips (
        organization TEXT NOT NULL,
        id TEXT NOT NULL,
        generation INTEGER NOT NULL,
        next INTEGER NOT NULL,
        head TEXT NOT NULL,
        PRIMARY KEY (organization, id, generation)
      ) STRICT, WITHOUT ROWID;
    `)
    prepareRetentionSchema(db)
    const read = prepareDeviceAuditRead(db)
    return {
      read,
      expire: prepareDeviceAuditRetention(db, read, now),
      totalChanges: db.prepare('SELECT total_changes() AS count'),
      hasRecord: db.prepare(`
        SELECT 1 FROM device_audit_records
        WHERE organization = $organization AND id = $id AND generation = $generation
          AND sequence = $sequence AND record = $record AND received_at = $receivedAt
      `),
      hasTip: db.prepare(`
        SELECT 1 FROM device_audit_tips
        WHERE organization = $organization AND id = $id AND generation = $generation
          AND next = $next AND head = $head
      `),
      insert: db.prepare(`
        INSERT INTO device_audit_records (organization, id, generation, sequence, record, received_at)
        VALUES ($organization, $id, $generation, $sequence, $record, $receivedAt)
      `),
      saveTip: db.prepare(`
        INSERT INTO device_audit_tips (organization, id, generation, next, head)
        VALUES ($organization, $id, $generation, $next, $head)
        ON CONFLICT (organization, id, generation) DO UPDATE
        SET next = excluded.next, head = excluded.head
      `),
    }
  })

  return {
    // The caller holds BEGIN IMMEDIATE and rolls back on failure.
    collect(scope, body) {
      const key = validateScope(scope)
      const records = validateBatch(key, body)
      return withStorage(() => {
        const current = read(key)
        const { first } = body
        if (first > current.next) fail(409, 'audit-gap')
        const expired = first < current.anchor.next ? validateExpiredPrefix(first, records, current.anchor) : 0
        if (expired === records.length) return { accepted: 0, duplicate: expired, ...current.anchor }

        let { next, head } = current
        const duplicate = Math.min(next - first, records.length)
        for (let index = expired; index < duplicate; index++) {
          if (records[index].hash !== current.hashes[first + index - current.anchor.next + 1]) {
            auditConflict()
          }
        }
        const pending = records.slice(duplicate)
        for (const record of pending) {
          if (record.previous !== head) auditConflict()
          head = record.hash
          next++
        }
        // Fail closed when a scope reaches the full-replay limit.
        if (next - current.anchor.next > maxAuditRecords) fail(503, 'unavailable')

        if (pending.length > 0) {
          const receivedAt = readAuditClock(now)
          const rows = pending.map((record, index) => ({
            ...key, sequence: current.next + index, record: encodeDeviceAuditRecord(record), receivedAt,
          }))
          const tip = { ...key, next, head }
          const before = totalChanges.get().count
          for (const row of rows) {
            if (insert.run(row).changes !== 1) fail(503, 'unavailable')
          }
          if (saveTip.run(tip).changes !== 1) fail(503, 'unavailable')

          // Check final values after all triggers, including any writes outside this batch.
          if (totalChanges.get().count - before !== rows.length + 1 ||
              !hasTip.get(tip) || rows.some(row => !hasRecord.get(row))) {
            fail(503, 'unavailable')
          }
        }
        return { accepted: pending.length, duplicate, next, head }
      })
    },

    expire(scope, policy) {
      const key = validateScope(scope)
      const { days, checkpoint } = policy ?? {}
      return withStorage(() => expire(key, days, checkpoint))
    },

    verify(scope, checkpoint) {
      const key = validateScope(scope)
      const snapshot = validateAuditCheckpoint(checkpoint)
      return withStorage(() => {
        const { next, head } = read(key, snapshot)
        return { next, head }
      })
    },
  }
}
