import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { validateAuditCheckpoint } from './device-audit-checkpoint.mjs'
import { makeAuditRecord } from './device-audit-fixture.mjs'
import { createDeviceAuditStore } from './device-audit-store.mjs'

const scope = { organization: 'synthetic-org', id: 'synthetic-device', generation: 1 }
const day = 86_400_000
const initial = { next: 1, head: '0'.repeat(64) }
const invalid = { status: 400, code: 'invalid-audit' }
const conflict = { status: 409, code: 'audit-conflict' }
const unavailable = { status: 503, code: 'unavailable' }

function setup(t, beforeOpen = () => {}) {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  beforeOpen(db)
  let time = 0
  const open = () => createDeviceAuditStore(db, { now: () => time })
  const store = open()
  function collect(first, records, key = scope) {
    db.exec('BEGIN IMMEDIATE')
    try {
      const result = store.collect(key, { id: key.id, generation: key.generation, first, records })
      db.exec('COMMIT')
      return result
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
  }
  const expire = (checkpoint, days = 1) => store.expire(scope, { days, checkpoint })
  return { db, store, open, collect, expire, setTime: value => { time = value } }
}

test('expires only checkpointed rows and continues collection across a persisted anchor', t => {
  const { db, store, open, collect, expire, setTime } = setup(t)
  const first = makeAuditRecord(undefined, { timestamp: Number.MAX_SAFE_INTEGER })
  const second = makeAuditRecord(first.hash, { timestamp: 0 })
  const third = makeAuditRecord(second.hash)
  const fourth = makeAuditRecord(third.hash)
  const boundary = { next: 2, head: first.hash }
  const tip = { next: 3, head: second.hash }
  const other = { ...scope, organization: 'other-org' }
  collect(1, [first, second])
  collect(1, [first], other)

  setTime(day - 1)
  assert.equal(collect(1, [first]).duplicate, 1)
  assert.equal(expire(boundary).expired, 0)
  setTime(day)
  assert.deepEqual(expire(boundary), { expired: 1, anchor: boundary, ...tip })
  assert.deepEqual(open().verify(scope, boundary), tip)
  assert.deepEqual(store.verify(other, initial), boundary)
  assert.throws(() => store.verify(scope, initial), conflict)
  const badThird = makeAuditRecord(first.hash)
  assert.throws(() => collect(1, [first, second, badThird]), conflict)
  assert.deepEqual(collect(1, [first, second, third]), {
    accepted: 1, duplicate: 2, next: 4, head: third.hash,
  })
  assert.deepEqual(collect(2, [second, third]), {
    accepted: 0, duplicate: 2, next: 4, head: third.hash,
  })
  assert.equal(expire(boundary).expired, 0)
  assert.equal(expire(tip).expired, 1)
  const thirdTip = { next: 4, head: third.hash }
  setTime(2 * day)
  assert.deepEqual(expire(thirdTip), { expired: 1, anchor: thirdTip, ...thirdTip })
  assert.deepEqual(db.prepare('SELECT sequence FROM device_audit_records WHERE organization = ?')
    .all(scope.organization), [])
  assert.deepEqual(collect(4, [fourth]), {
    accepted: 1, duplicate: 0, next: 5, head: fourth.hash,
  })
})

test('legacy rows survive migration and stop expiration of the remaining prefix', t => {
  const first = makeAuditRecord()
  const second = makeAuditRecord(first.hash)
  const { db, collect, expire, setTime } = setup(t, database => {
    database.exec(`
      CREATE TABLE device_audit_records (
        organization TEXT NOT NULL, id TEXT NOT NULL, generation INTEGER NOT NULL,
        sequence INTEGER NOT NULL CHECK (sequence >= 1), record TEXT NOT NULL,
        PRIMARY KEY (organization, id, generation, sequence)
      ) STRICT, WITHOUT ROWID;
    `)
    database.prepare('INSERT INTO device_audit_records VALUES (?, ?, ?, 1, ?)')
      .run(scope.organization, scope.id, scope.generation, JSON.stringify(first))
  })
  db.prepare('INSERT INTO device_audit_tips VALUES (?, ?, ?, 2, ?)')
    .run(scope.organization, scope.id, scope.generation, first.hash)
  collect(2, [second])
  setTime(2 * day)
  assert.equal(expire({ next: 3, head: second.hash }).expired, 0)
  assert.deepEqual(db.prepare('SELECT received_at FROM device_audit_records ORDER BY sequence')
    .all().map(row => row.received_at), [null, 0])
})

test('uses server receipt order even when the trusted clock moves backwards', t => {
  const { collect, expire, setTime } = setup(t)
  const first = makeAuditRecord()
  const second = makeAuditRecord(first.hash)
  setTime(day)
  collect(1, [first])
  setTime(0)
  collect(2, [second])
  setTime(day)
  assert.equal(expire({ next: 3, head: second.hash }).expired, 0)
})

test('rejects invalid policy, unverifiable checkpoints, and a changed anchor', t => {
  const { db, store, collect, expire, setTime } = setup(t)
  const first = makeAuditRecord()
  const second = makeAuditRecord(first.hash)
  const checkpoint = { next: 2, head: first.hash }
  const tip = { next: 3, head: second.hash }
  collect(1, [first, second])
  setTime(2 * day)
  for (const days of [null, 0, -1, 1.5, '1']) assert.throws(() => expire(checkpoint, days), invalid)
  assert.throws(() => store.expire(scope, { checkpoint }), invalid)
  assert.throws(() => expire({ ...checkpoint, head: second.hash }), conflict)
  assert.throws(() => expire({ ...tip, next: 4 }), conflict)
  assert.deepEqual(store.verify(scope, initial), tip)
  expire(checkpoint)
  db.prepare('UPDATE device_audit_anchors SET head = ?').run(second.hash)
  assert.throws(() => store.verify(scope, tip), conflict)
  assert.throws(() => expire(tip), conflict)
  assert.throws(() => collect(3, [makeAuditRecord(second.hash)]), conflict)
})

test('rejects changing checkpoints without invoking getters, proxy traps or writes', t => {
  const { db, store, collect, expire, setTime } = setup(t)
  const first = makeAuditRecord()
  const second = makeAuditRecord(first.hash)
  collect(1, [first, second])
  setTime(day)
  const boundary = { next: 2, head: first.hash }
  const changes = db.prepare('SELECT total_changes() AS count')
  const before = changes.get().count
  let calls = 0
  for (const checkpoint of [
    { get next() { return ++calls <= 3 ? 2 : 3 }, head: first.hash },
    { next: 2, get head() { calls++; return first.hash } },
    new Proxy(boundary, { getPrototypeOf() { calls++; return Object.prototype } }),
    ...['next', 'head'].map(key => Object.defineProperty({ ...boundary }, key, { enumerable: false })),
  ]) {
    assert.throws(() => expire(checkpoint), invalid)
    assert.throws(() => store.verify(scope, checkpoint), invalid)
  }
  assert.equal(calls, 0)
  assert.equal(changes.get().count, before)
  assert.deepEqual(store.verify(scope, initial), { next: 3, head: second.hash })
})

test('snapshots plain and frozen checkpoints before reading the retention clock', t => {
  const { db, collect } = setup(t)
  const first = makeAuditRecord()
  const second = makeAuditRecord(first.hash)
  collect(1, [first, second])
  const boundary = Object.freeze({ next: 2, head: first.hash })
  const plain = { ...boundary }
  const tip = { next: 3, head: second.hash }
  const store = createDeviceAuditStore(db, { now: () => {
    Object.assign(plain, tip)
    return day
  } })
  for (const checkpoint of [plain, boundary]) {
    const snapshot = validateAuditCheckpoint(checkpoint)
    assert.notEqual(snapshot, checkpoint)
    assert.ok(Object.isFrozen(snapshot))
    assert.deepEqual(snapshot, boundary)
    assert.deepEqual(store.verify(scope, checkpoint), tip)
  }
  assert.equal(Object.isFrozen(plain), false)
  assert.deepEqual(store.expire(scope, { days: 1, checkpoint: plain }), { expired: 1, anchor: boundary, ...tip })
  assert.equal(store.expire(scope, { days: 1, checkpoint: boundary }).expired, 0)
})

for (const [name, trigger] of [
  ['ignored deletion', 'BEFORE DELETE ON device_audit_records BEGIN SELECT RAISE(IGNORE); END'],
  ['ignored anchor', 'BEFORE INSERT ON device_audit_anchors BEGIN SELECT RAISE(IGNORE); END'],
  ['rewritten anchor', `AFTER INSERT ON device_audit_anchors
    BEGIN UPDATE device_audit_anchors SET head = 'changed'; END`],
]) {
  test(`rolls back expiration after ${name}`, t => {
    const { db, store, collect, expire, setTime } = setup(t)
    const first = makeAuditRecord()
    const checkpoint = { next: 2, head: first.hash }
    collect(1, [first])
    setTime(day)
    db.exec(`CREATE TRIGGER retention_fault ${trigger};`)
    assert.throws(() => expire(checkpoint), unavailable)
    assert.deepEqual(store.verify(scope, initial), checkpoint)
    assert.equal(db.prepare('SELECT count(*) AS count FROM device_audit_anchors').get().count, 0)
  })
}
