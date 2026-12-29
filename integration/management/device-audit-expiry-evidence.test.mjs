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
const day = 86_400_000
const policy = { days: 1 }
const conflict = { status: 409, code: 'audit-conflict' }
const unavailable = { status: 503, code: 'unavailable' }

function setup(t) {
  const directory = mkdtempSync(join(tmpdir(), 'audit-expiry-'))
  let time = 0
  const clock = { now: () => time }
  const state = {
    restart() {
      state.ledger?.close()
      state.central?.close()
      state.ledger = new DatabaseSync(join(directory, 'ledger.sqlite'))
      state.central = new DatabaseSync(join(directory, 'central.sqlite'))
      state.store = createDeviceAuditStore(state.central, clock)
      state.witness = createDeviceAuditCheckpoints(state.ledger, state.central, clock)
    },
    collect(first, ...records) {
      state.central.exec('BEGIN IMMEDIATE')
      try {
        state.store.collect(scope, { id: scope.id, generation: scope.generation, first, records })
        state.central.exec('COMMIT')
      } catch (error) {
        state.central.exec('ROLLBACK')
        throw error
      }
    },
    advance() { time += day },
  }
  t.after(() => {
    state.ledger.close()
    state.central.close()
    rmSync(directory, { recursive: true, force: true })
  })
  state.restart()
  state.collect(1, makeAuditRecord())
  return state
}

function expectConflict(db) {
  db.restart()
  assert.throws(() => db.witness.record(scope), conflict)
  assert.throws(() => db.witness.expire(scope, policy), conflict)
}

test('binds the retained suffix after partial expiry and rejects backdating across restart', t => {
  const db = setup(t)
  const first = db.witness.record(scope)
  db.advance()
  const second = makeAuditRecord(first.head)
  db.collect(2, second)
  const tip = db.witness.record(scope)
  assert.deepEqual(db.witness.expire(scope, policy), { expired: 1, anchor: first, ...tip })
  db.restart()
  assert.deepEqual(db.witness.record(scope), tip)
  assert.equal(db.witness.expire(scope, policy).expired, 0)
  db.central.exec('UPDATE device_audit_records SET received_at = 0 WHERE sequence = 2')
  expectConflict(db)
  db.collect(3, makeAuditRecord(second.hash))
  expectConflict(db)
  assert.equal(db.ledger.prepare('SELECT max(next) AS n FROM device_audit_checkpoints').get().n, 3)
  assert.equal(db.central.prepare('SELECT count(*) AS n FROM device_audit_records').get().n, 2)
  db.central.prepare('UPDATE device_audit_records SET received_at = ? WHERE sequence = 2').run(day)
  db.advance()
  assert.equal(db.witness.expire(scope, policy).expired, 1)
  assert.equal(db.witness.record(scope).next, 4)
})

test('expiry checks the deletion snapshot and rolls back a same-connection edit', t => {
  const db = setup(t)
  db.central.exec('UPDATE device_audit_records SET received_at = 1')
  db.witness.record(scope)
  function now() {
    db.central.exec('UPDATE device_audit_records SET received_at = 0')
    return day
  }
  const witness = createDeviceAuditCheckpoints(db.ledger, db.central, { now })
  assert.throws(() => witness.expire(scope, policy), conflict)
  assert.equal(db.central.prepare('SELECT received_at FROM device_audit_records').get().received_at, 1)
})

test('null receipts stop expiry and cannot be replaced by zero', t => {
  const db = setup(t)
  db.central.exec('UPDATE device_audit_records SET received_at = NULL')
  db.witness.record(scope)
  db.advance()
  assert.equal(db.witness.expire(scope, policy).expired, 0)
  db.central.exec('UPDATE device_audit_records SET received_at = 0')
  expectConflict(db)
})

test('missing legacy evidence cannot be learned from the collector on retry', t => {
  const db = setup(t)
  db.witness.record(scope)
  db.ledger.exec('DROP TABLE device_audit_receipts')
  db.advance()
  expectConflict(db)
})

test('rejects a fabricated anchor at the recorded tip with all fresh rows missing', t => {
  const db = setup(t)
  const tip = db.witness.record(scope)
  db.central.exec(`
    DELETE FROM device_audit_records;
    INSERT INTO device_audit_anchors
      SELECT organization, id, generation, next, head, next - 1 FROM device_audit_tips;
  `)
  assert.deepEqual(db.store.verify(scope, tip), tip)
  expectConflict(db)
})

test('rejects even policy-eligible central expiry outside the witness', t => {
  const db = setup(t)
  const checkpoint = db.witness.record(scope)
  db.advance()
  assert.equal(db.store.expire(scope, { days: 1, checkpoint }).expired, 1)
  expectConflict(db)
})

test('rejects a coherent pre-expiry restore with unchanged tip', t => {
  const db = setup(t)
  const tip = db.witness.record(scope)
  db.central.exec('CREATE TEMP TABLE prior AS SELECT * FROM device_audit_records')
  db.advance()
  assert.equal(db.witness.expire(scope, policy).expired, 1)
  db.central.exec(`
    DELETE FROM device_audit_anchors;
    INSERT INTO device_audit_records SELECT * FROM prior;
  `)
  assert.deepEqual(db.store.verify(scope, tip), tip)
  expectConflict(db)
})

test('requires recorded coverage and confirms successive boundaries across restarts', t => {
  const db = setup(t)
  assert.throws(() => db.witness.expire(scope, policy), conflict)
  const first = db.witness.record(scope)
  assert.equal(db.witness.expire(scope, policy).expired, 0)
  const second = makeAuditRecord(first.head)
  db.collect(2, second)
  const tip = { next: 3, head: second.hash }
  db.advance()
  assert.deepEqual(db.witness.expire(scope, { ...policy, checkpoint: tip }),
    { expired: 1, anchor: first, ...tip })
  db.restart()
  assert.equal(db.witness.expire(scope, policy).expired, 0)
  assert.deepEqual(db.witness.record(scope), tip)
  assert.deepEqual(db.witness.expire(scope, policy), { expired: 1, anchor: tip, ...tip })
  db.restart()
  assert.deepEqual(db.witness.record(scope), tip)
  assert.equal(db.witness.expire(scope, policy).expired, 0)
  const table = 'device_audit_expiry_evidence'
  assert.deepEqual(db.ledger.prepare(`SELECT next, head FROM ${table} WHERE confirmed = 1 ORDER BY next`)
    .all().map(row => ({ ...row })), [first, tip])
  assert.throws(() => db.ledger.exec(`DELETE FROM ${table}`), /immutable/)
  assert.throws(() => db.ledger.exec(`UPDATE ${table} SET next = 9`), /immutable/)
  assert.throws(() => db.ledger.exec(`INSERT OR REPLACE INTO ${table} SELECT * FROM ${table}`), /must advance/)
})

test('failed staging rolls back central expiry, failed confirmation blocks even after restore', t => {
  const db = setup(t)
  const tip = db.witness.record(scope)
  db.advance()
  db.central.exec('CREATE TEMP TABLE prior AS SELECT * FROM device_audit_records')
  db.ledger.exec(`
    CREATE TRIGGER reject_stage BEFORE INSERT ON device_audit_expiry_evidence
    BEGIN SELECT RAISE(IGNORE); END;
  `)
  assert.throws(() => db.witness.expire(scope, policy), unavailable)
  assert.deepEqual(db.witness.record(scope), tip)
  db.ledger.exec(`
    DROP TRIGGER reject_stage;
    CREATE TRIGGER reject_confirmation BEFORE INSERT ON device_audit_expiry_evidence
    WHEN NEW.confirmed = 1 BEGIN SELECT RAISE(IGNORE); END;
  `)
  assert.throws(() => db.witness.expire(scope, policy), unavailable)
  assert.equal(db.central.prepare('SELECT count(*) AS n FROM device_audit_records').get().n, 0)
  assert.throws(() => db.witness.record(scope), unavailable)
  db.central.exec(`
    DELETE FROM device_audit_anchors;
    INSERT INTO device_audit_records SELECT * FROM prior;
  `)
  db.ledger.exec('DROP TRIGGER reject_confirmation')
  db.restart()
  assert.throws(() => db.witness.record(scope), unavailable)
  assert.throws(() => db.witness.expire(scope, policy), unavailable)
  assert.equal(db.witness.record({ ...scope, generation: 2 }).next, 1)
})
