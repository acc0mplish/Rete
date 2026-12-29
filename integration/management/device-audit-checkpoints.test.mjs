import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { createDeviceAuditCheckpoints } from './device-audit-checkpoints.mjs'
import { makeAuditRecord } from './registry/device-audit-fixture.mjs'
import { createDeviceAuditStore } from './registry/device-audit-store.mjs'

const scope = { organization: 'synthetic-org', id: 'synthetic-device', generation: 1 }
const initial = { next: 1, head: '0'.repeat(64) }
const conflict = { status: 409, code: 'audit-conflict' }
const invalid = { status: 400, code: 'invalid-audit' }
const unavailable = { status: 503, code: 'unavailable' }

function setup(t) {
  const directory = mkdtempSync(join(tmpdir(), 'device-audit-checkpoints-'))
  const centralPath = join(directory, 'collector.sqlite')
  const ledgerPath = join(directory, 'checkpoints.sqlite')
  const central = new DatabaseSync(centralPath)
  const store = createDeviceAuditStore(central)
  const reader = new DatabaseSync(centralPath, { readOnly: true })
  let ledger = new DatabaseSync(ledgerPath)
  t.after(() => {
    ledger.close()
    reader.close()
    central.close()
    rmSync(directory, { recursive: true, force: true })
  })

  return {
    central, centralPath, store,
    get ledger() { return ledger },
    openVerifier() { return createDeviceAuditCheckpoints(ledger, reader) },
    reopen() {
      ledger.close()
      ledger = new DatabaseSync(ledgerPath)
      return createDeviceAuditCheckpoints(ledger, reader)
    },
    collect(first, records, key = scope) {
      central.exec('BEGIN IMMEDIATE')
      try {
        store.collect(key, { id: key.id, generation: key.generation, first, records })
        central.exec('COMMIT')
      } catch (error) {
        central.exec('ROLLBACK')
        throw error
      }
    },
    history(key = scope) {
      return ledger.prepare(`
        SELECT next, head FROM device_audit_checkpoints
        WHERE organization = ? AND id = ? AND generation = ? ORDER BY next
      `).all(key.organization, key.id, key.generation).map(row => ({ ...row }))
    },
  }
}

test('appends across reopen, isolates scopes, and keeps exact retries idempotent', t => {
  const setupDb = setup(t)
  let verifier = setupDb.openVerifier()
  const first = makeAuditRecord()
  const second = makeAuditRecord(first.hash)
  const earlier = { next: 2, head: first.hash }
  const latest = { next: 3, head: second.hash }
  setupDb.collect(1, [first])
  assert.deepEqual(verifier.record(scope), earlier)

  verifier = setupDb.reopen()
  assert.deepEqual(verifier.record(scope), earlier)
  setupDb.collect(2, [second])
  assert.deepEqual(verifier.record(scope), latest)
  assert.deepEqual(verifier.record(scope), latest)
  assert.deepEqual(setupDb.history(), [earlier, latest])

  const different = makeAuditRecord(undefined, { timestamp: first.timestamp + 1 })
  for (const key of [{ ...scope, organization: 'other-org' }, { ...scope, generation: 2 }]) {
    assert.deepEqual(verifier.record(key), initial)
    setupDb.collect(1, [different], key)
    const next = { next: 2, head: different.hash }
    assert.deepEqual(verifier.record(key), next)
    assert.deepEqual(setupDb.history(key), [initial, next])
  }
  assert.deepEqual(setupDb.history(), [earlier, latest])
  assert.deepEqual(setupDb.ledger.prepare("SELECT name FROM sqlite_schema WHERE type = 'table' ORDER BY name")
    .all().map(row => row.name), [
    'device_audit_checkpoints', 'device_audit_expiry_evidence', 'device_audit_receipts',
  ])
  assert.deepEqual(setupDb.ledger.prepare('PRAGMA table_info(device_audit_checkpoints)')
    .all().map(row => row.name), ['organization', 'id', 'generation', 'next', 'head'])
})

test('rejects central deletion, coherent rollback, and coherent fork against reopened evidence', t => {
  const setupDb = setup(t)
  const { central, store } = setupDb
  const first = makeAuditRecord()
  const second = makeAuditRecord(first.hash)
  const earlier = { next: 2, head: first.hash }
  const latest = { next: 3, head: second.hash }
  setupDb.collect(1, [first])
  setupDb.openVerifier().record(scope)
  setupDb.collect(2, [second])
  setupDb.openVerifier().record(scope)
  const verifier = setupDb.reopen()

  central.exec('DELETE FROM device_audit_records WHERE sequence = 2')
  assert.throws(() => verifier.record(scope), conflict)
  central.prepare('UPDATE device_audit_tips SET next = ?, head = ?').run(earlier.next, earlier.head)
  assert.deepEqual(store.verify(scope, initial), earlier)
  assert.throws(() => verifier.record(scope), conflict)

  const fork = makeAuditRecord(first.hash, { timestamp: second.timestamp + 1 })
  const third = makeAuditRecord(fork.hash)
  setupDb.collect(2, [fork, third])
  assert.deepEqual(store.verify(scope, earlier), { next: 4, head: third.hash })
  assert.throws(() => verifier.record(scope), conflict)

  central.exec('DELETE FROM device_audit_records; DELETE FROM device_audit_tips')
  assert.deepEqual(store.verify(scope, initial), initial)
  assert.throws(() => verifier.record(scope), conflict)
  assert.deepEqual(setupDb.history(), [earlier, latest])
})

test('protects existing evidence and rolls back a failed append', t => {
  const setupDb = setup(t)
  const { ledger } = setupDb
  const verifier = setupDb.openVerifier()
  const first = makeAuditRecord()
  const second = makeAuditRecord(first.hash)
  setupDb.collect(1, [first])
  const earlier = verifier.record(scope)
  assert.throws(() => ledger.exec('UPDATE device_audit_checkpoints SET next = 7'), /immutable/)
  assert.throws(() => ledger.exec('DELETE FROM device_audit_checkpoints'), /immutable/)
  assert.throws(() => ledger.prepare('INSERT OR REPLACE INTO device_audit_checkpoints VALUES (?, ?, ?, ?, ?)')
    .run(scope.organization, scope.id, scope.generation, earlier.next, second.hash), /must advance/)

  setupDb.collect(2, [second])
  ledger.exec(`
    CREATE TRIGGER reject_checkpoint BEFORE INSERT ON device_audit_checkpoints
    BEGIN SELECT RAISE(IGNORE); END;
  `)
  assert.throws(() => verifier.record(scope), unavailable)
  assert.deepEqual(setupDb.history(), [earlier])
  ledger.exec('DROP TRIGGER reject_checkpoint')
  const latest = { next: 3, head: second.hash }
  assert.deepEqual(verifier.record(scope), latest)
  assert.deepEqual(setupDb.history(), [earlier, latest])
})

test('receipt evidence is immutable and a failed suffix write leaves both stores intact', t => {
  const state = setup(t)
  const { central, ledger } = state
  const first = makeAuditRecord()
  state.collect(1, [first, makeAuditRecord(first.hash)])
  central.exec('UPDATE device_audit_records SET received_at = sequence - 1')
  const witness = createDeviceAuditCheckpoints(ledger, central, { now: () => 86_400_000 })
  const tip = witness.record(scope)
  assert.throws(() => ledger.exec('DELETE FROM device_audit_receipts'), /immutable/)
  assert.throws(() => ledger.exec('UPDATE device_audit_receipts SET first = 2'), /immutable/)
  assert.throws(() => ledger.exec(
    'INSERT OR REPLACE INTO device_audit_receipts SELECT * FROM device_audit_receipts'), /immutable/)
  ledger.exec(`
    CREATE TRIGGER reject_receipt BEFORE INSERT ON device_audit_receipts
    BEGIN SELECT RAISE(IGNORE); END;
  `)
  assert.throws(() => witness.expire(scope, { days: 1 }), unavailable)
  assert.deepEqual(witness.record(scope), tip)
  assert.equal(central.prepare('SELECT count(*) AS n FROM device_audit_records').get().n, 2)
  ledger.exec('DROP TRIGGER reject_receipt')
  assert.equal(witness.expire(scope, { days: 1 }).expired, 1)
})

test('rejects a shared collector database and an uncommitted collector tip', t => {
  const { central, centralPath, ledger, store } = setup(t)
  assert.throws(() => createDeviceAuditCheckpoints(central, central), invalid)
  const alias = new DatabaseSync(centralPath)
  t.after(() => alias.close())
  assert.throws(() => createDeviceAuditCheckpoints(alias, central), invalid)

  const verifier = createDeviceAuditCheckpoints(ledger, central)
  const record = makeAuditRecord()
  central.exec('BEGIN IMMEDIATE')
  try {
    store.collect(scope, { id: scope.id, generation: scope.generation, first: 1, records: [record] })
    assert.throws(() => verifier.record(scope), unavailable)
  } finally {
    central.exec('ROLLBACK')
  }
  assert.deepEqual(verifier.record(scope), initial)
})
