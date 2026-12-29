import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { makeAuditRecord } from './device-audit-fixture.mjs'
import { createDeviceAuditStore } from './device-audit-store.mjs'

const scope = { organization: 'synthetic-org', id: 'synthetic-device', generation: 1 }
const initial = { next: 1, head: '0'.repeat(64) }
const invalid = { status: 400, code: 'invalid-audit' }
const conflict = { status: 409, code: 'audit-conflict' }
const gap = { status: 409, code: 'audit-gap' }
const unavailable = { status: 503, code: 'unavailable' }

function setup(t) {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  const store = createDeviceAuditStore(db)

  function transaction(operation) {
    db.exec('BEGIN IMMEDIATE')
    try {
      const result = operation()
      db.exec('COMMIT')
      return result
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
  }

  function collect(first, records, key = scope, overrides = {}) {
    const { id, generation } = key
    return transaction(() => store.collect(key, { id, generation, first, records, ...overrides }))
  }

  return { db, store, collect, transaction }
}

test('appends, retries, and counts partial retransmissions by scope', t => {
  const { collect, store } = setup(t)
  const first = makeAuditRecord()
  const second = makeAuditRecord(first.hash)
  const third = makeAuditRecord(second.hash)
  assert.deepEqual(collect(1, [first, second]), {
    accepted: 2, duplicate: 0, next: 3, head: second.hash,
  })
  assert.deepEqual(collect(1, [first]), {
    accepted: 0, duplicate: 1, next: 3, head: second.hash,
  })
  assert.deepEqual(collect(2, [second, third]), {
    accepted: 1, duplicate: 1, next: 4, head: third.hash,
  })
  assert.deepEqual(store.verify(scope, { next: 2, head: first.hash }), { next: 4, head: third.hash })
  for (const key of [{ ...scope, organization: 'other-org' }, { ...scope, generation: 2 },
    { ...scope, id: 'other-device' }]) {
    assert.deepEqual(store.verify(key, initial), initial)
    assert.deepEqual(collect(1, [first], key), {
      accepted: 1, duplicate: 0, next: 2, head: first.hash,
    })
  }
})

test('rejects malformed batches, missing sequences, and forks without advancing', t => {
  const { collect, store } = setup(t)
  const first = makeAuditRecord()
  const second = makeAuditRecord(first.hash)
  const invalidSecond = { ...second, hash: 'f'.repeat(64) }
  assert.throws(() => collect(1, [first, invalidSecond]), invalid)
  assert.throws(() => collect(1, [first], scope, { extra: true }), invalid)
  assert.throws(() => collect(1, [first], scope, { id: 'other-device' }), invalid)
  assert.throws(() => collect(1, [first], scope, { generation: 2 }), invalid)
  for (const position of [0, -1, 1.5, '1', Number.MAX_SAFE_INTEGER]) {
    assert.throws(() => collect(position, [first]), invalid)
  }
  for (const batch of [[], Array(1), Array(33).fill(first)]) {
    assert.throws(() => collect(1, batch), invalid)
  }
  assert.throws(() => collect(2, [second]), gap)
  assert.throws(() => collect(1, [second, first]), conflict)
  assert.deepEqual(store.verify(scope, initial), initial)

  collect(1, [first])
  const fork = makeAuditRecord(undefined, { timestamp: first.timestamp + 1 })
  assert.throws(() => collect(1, [fork]), conflict)
  assert.throws(() => collect(2, [second, first]), conflict)
  assert.throws(() => collect(3, [makeAuditRecord(second.hash)]), gap)
  assert.deepEqual(store.verify(scope, initial), { next: 2, head: first.hash })
})

test('detects wrong checkpoints, raw record edits, gaps, and deleted tails', t => {
  const { collect, db, store, transaction } = setup(t)
  const first = makeAuditRecord()
  const second = makeAuditRecord(first.hash)
  collect(1, [first, second])
  const earlier = { next: 2, head: first.hash }
  const latest = { next: 3, head: second.hash }
  assert.deepEqual(store.verify(scope, earlier), latest)
  assert.throws(() => store.verify(scope, { ...earlier, head: second.hash }), conflict)
  assert.throws(() => store.verify(scope, { ...latest, next: 4 }), conflict)
  assert.throws(() => store.verify(scope, { ...earlier, head: '0'.repeat(63) + '\n' }), invalid)

  for (const mutation of [
    "UPDATE device_audit_records SET record = json_set(record, '$.timestamp', 0) WHERE sequence = 1",
    "UPDATE device_audit_records SET record = record || ' ' WHERE sequence = 1",
    'DELETE FROM device_audit_records WHERE sequence = 1',
    'DELETE FROM device_audit_records WHERE sequence = 2',
    "UPDATE device_audit_tips SET head = 'wrong'",
  ]) {
    assert.throws(() => transaction(() => {
      db.exec(mutation)
      store.verify(scope, earlier)
    }), conflict)
    assert.deepEqual(store.verify(scope, latest), latest)
  }

  db.exec('DELETE FROM device_audit_records WHERE sequence = 2')
  assert.throws(() => store.verify(scope, latest), conflict)
  assert.throws(() => collect(2, [second]), conflict)
  db.prepare('UPDATE device_audit_tips SET next = ?, head = ?').run(earlier.next, earlier.head)
  assert.deepEqual(store.verify(scope, earlier), earlier)
  assert.throws(() => store.verify(scope, latest), conflict)
})

test('caller rolls back an SQLite failure after the first insert', t => {
  const { collect, db, store } = setup(t)
  const first = makeAuditRecord()
  const second = makeAuditRecord(first.hash)
  db.exec(`
    CREATE TRIGGER reject_second_audit BEFORE INSERT ON device_audit_records
    WHEN NEW.sequence = 2
    BEGIN
      SELECT RAISE(ABORT, 'synthetic failure');
    END;
  `)
  assert.throws(() => collect(1, [first, second]), unavailable)
  assert.equal(db.prepare('SELECT count(*) AS count FROM device_audit_records').get().count, 0)
  assert.deepEqual(store.verify(scope, initial), initial)
  assert.deepEqual(collect(1, [first]), { accepted: 1, duplicate: 0, next: 2, head: first.hash })
})

for (const [name, trigger] of [
  ['ignored append', `BEFORE INSERT ON device_audit_records WHEN NEW.sequence = 2
    BEGIN SELECT RAISE(IGNORE); END`],
  ['ignored tip insert', `BEFORE INSERT ON device_audit_tips
    BEGIN SELECT RAISE(IGNORE); END`],
  ['rewritten record', `AFTER INSERT ON device_audit_records
    BEGIN UPDATE device_audit_records SET record = '{}' WHERE id = NEW.id AND sequence = 1; END`],
  ['rewritten tip', `AFTER INSERT ON device_audit_tips
    BEGIN UPDATE device_audit_tips SET next = 1 WHERE id = NEW.id; END`],
  ['deleted tip', `AFTER INSERT ON device_audit_tips
    BEGIN DELETE FROM device_audit_tips WHERE id = NEW.id; END`],
  ['deleted append', `AFTER INSERT ON device_audit_tips
    BEGIN DELETE FROM device_audit_records WHERE id = NEW.id AND sequence = 1; END`],
  ['collateral deletion', `AFTER INSERT ON device_audit_tips
    BEGIN DELETE FROM device_audit_records WHERE id <> NEW.id; END`],
]) {
  test(`rejects ${name} and rolls back the entire batch`, t => {
    const { collect, db, store } = setup(t)
    const first = makeAuditRecord()
    const other = { ...scope, id: 'other-device' }
    collect(1, [first], other)
    db.exec(`CREATE TRIGGER audit_fault ${trigger};`)
    assert.throws(() => collect(1, [first, makeAuditRecord(first.hash)]), unavailable)
    assert.deepEqual(store.verify(scope, initial), initial)
    assert.equal(db.prepare('SELECT count(*) AS n FROM device_audit_tips WHERE id = ?').get(scope.id).n, 0)
    assert.deepEqual(store.verify(other, initial), { next: 2, head: first.hash })
  })
}

test('ignored tip update rolls back new rows and preserves the previous checkpoint', t => {
  const { collect, db, store } = setup(t)
  const first = makeAuditRecord()
  collect(1, [first])
  db.exec(`CREATE TRIGGER ignore_tip BEFORE UPDATE ON device_audit_tips
    BEGIN SELECT RAISE(IGNORE); END;`)
  assert.throws(() => collect(2, [makeAuditRecord(first.hash)]), unavailable)
  assert.deepEqual(store.verify(scope, initial), { next: 2, head: first.hash })
})
