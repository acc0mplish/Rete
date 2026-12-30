import assert from 'node:assert/strict'
import { copyFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import {
  account, active, assertNoPrincipal, assertFreshRevision, batch, dump, fixture, identity,
  issuer, maxAge, outcome, q, start, userTables,
} from './fault-fixture.mjs'

test('explicit init preserves timestamps, revocation, renewal and privacy', t => {
  const f = fixture(t), db = f.connect()
  assert.throws(() => f.open(db)); assert.deepEqual(userTables(db), [])
  const directory = f.open(db, { initialize: true })
  assert.equal(directory.generation(), 0); assert.equal(directory.resolve(identity), null)
  assert.throws(() => f.open(db, { initialize: true }))
  const outsider = 'synthetic-unrecognized-subject-798'
  directory.syncOidc(batch(start, [active, { subject: outsider, active: true }]))
  assert.equal(directory.generation(), 1)
  assert.equal(directory.resolve({ issuer, subject: outsider }), null)
  const original = directory.resolve(identity)
  assert.equal(original.syncedAt, start); assert.ok(!dump(db).includes(outsider))
  db.close()
  f.clock.now = start + 1000
  const reopenDb = f.connect(), reopened = f.open(reopenDb)
  assert.equal(reopened.generation(), 1)
  const reopenedPrincipal = reopened.resolve(identity)
  assert.equal(reopenedPrincipal.syncedAt, start)
  assertFreshRevision(reopenedPrincipal, original)
  f.clock.now = start + 2000
  reopened.syncOidc(batch(start + 2000, [])); assert.equal(reopened.generation(), 2)
  reopenDb.close()
  f.clock.now = start + 3000
  const third = f.open(f.connect())
  assert.equal(third.generation(), 2); assert.equal(third.resolve(identity), null)
  assert.deepEqual(third.list(), [])
  f.clock.now = start + 4000
  third.syncOidc(batch(start + 4000, [active])); assert.equal(third.generation(), 3)
  const renewed = third.resolve(identity)
  assert.equal(renewed.syncedAt, start + 4000)
  assert.notEqual(renewed.revision, original.revision)
  assert.notEqual(renewed.revision, reopenedPrincipal.revision)
  f.clock.now = start + 5000
  third.syncOidc(batch(f.clock.now, []))
  assert.equal(third.generation(), 4)
  assert.equal(third.resolve(identity), null)
  assert.deepEqual(third.list(), [])
  f.clock.now = start + 6000
  third.syncOidc(batch(f.clock.now))
  assert.equal(third.generation(), 5)
  assertFreshRevision(third.resolve(identity), { ...renewed, syncedAt: f.clock.now })
})

test('competing handles fail closed on changed generation without overwrites', t => {
  const f = fixture(t)
  const first = f.open(f.connect(), { initialize: true })
  first.syncOidc(batch(start))
  const initial = first.resolve(identity), second = f.open(f.connect())
  assertFreshRevision(second.resolve(identity), initial)
  f.clock.now = start + 10; first.syncOidc(batch(start + 10, []))
  assert.equal(first.generation(), 2); assertNoPrincipal(second)
  f.clock.now = start + 20
  assert.throws(() => second.syncOidc(batch(start + 20, [active])))
  assert.equal(first.generation(), 2); assert.deepEqual(first.list(), [])
  f.clock.now = start + 30; const third = f.open(f.connect())
  assert.equal(third.generation(), 2)
  third.syncOidc(batch(start + 30, [active])); const fresh = third.resolve(identity)
  f.clock.now = start + 40
  assert.throws(() => first.syncOidc(batch(start + 40, [])))
  assert.equal(third.generation(), 3); assert.deepEqual(third.resolve(identity), fresh)
})

test('reinit, another organization and changed catalog deny without data loss', t => {
  const f = fixture(t), db = f.connect()
  const directory = f.open(db, { initialize: true })
  directory.syncOidc(batch(start)); const principal = directory.resolve(identity)
  assert.throws(() => f.open(db, { initialize: true }))
  const other = 'other-synthetic-org'
    , otherOptions = { organizationId: other, accounts: [account({ organizationId: other })] }
  assert.throws(() => f.open(db, otherOptions))
  assert.throws(() => f.open(db, { ...otherOptions, initialize: true }))
  assert.throws(() => f.open(db, { accounts: [account({ permissions: ['member.read'] })] }))
  assert.throws(() => f.open(db, { accounts: [account({ role: 'admin' })] }))
  assert.equal(directory.generation(), 1); assert.deepEqual(directory.resolve(identity), principal)
  db.close(); const reopened = f.open(f.connect())
  assert.equal(reopened.generation(), 1); assertFreshRevision(reopened.resolve(identity), principal)
})

test('minimumGeneration rejects restored older database and unguarded allows it', t => {
  const f = fixture(t), backup = join(f.dir, 'older.sqlite')
  const db = f.connect(), directory = f.open(db, { initialize: true })
  directory.syncOidc(batch(start))
  const original = directory.resolve(identity)
  db.close(); copyFileSync(f.filename, backup)
  f.clock.now = start + 10
  const liveDb = f.connect(), live = f.open(liveDb)
  live.syncOidc(batch(start + 10, [])); assert.equal(live.generation(), 2); liveDb.close()
  copyFileSync(backup, f.filename)
  const restoredDb = f.connect()
  const unguarded = f.open(restoredDb)
  assert.equal(unguarded.generation(), 1)
  const unguardedPrincipal = unguarded.resolve(identity)
  assertFreshRevision(unguardedPrincipal, original)
  restoredDb.close()
  const checkedDb = f.connect()
  assert.throws(() => f.open(checkedDb, { minimumGeneration: 2 }))
  const restored = f.open(checkedDb, { minimumGeneration: 1 })
  assert.equal(restored.generation(), 1)
  assertFreshRevision(restored.resolve(identity), unguardedPrincipal)
  f.clock.now = start + 20; restored.syncOidc(batch(start + 20, []))
  assert.equal(restored.generation(), 2)
})

test('freshness boundary, future, replay and backwards clock fail closed', t => {
  const f = fixture(t), firstDb = f.connect()
  const directory = f.open(firstDb, { initialize: true })
  directory.syncOidc(batch(start)); const original = directory.resolve(identity)
  assert.throws(() => directory.syncOidc(batch(start + 1)))
  assert.equal(directory.generation(), 1); assert.deepEqual(directory.resolve(identity), original)
  firstDb.close()
  f.clock.now = start + maxAge
  const boundaryDb = f.connect(), boundary = f.open(boundaryDb)
  assertFreshRevision(boundary.resolve(identity), original)
  assert.throws(() => boundary.syncOidc(batch(start)))
  f.clock.now = start + maxAge + 1; assertNoPrincipal(boundary); boundaryDb.close()
  f.clock.now = start + maxAge + 101
  const laterDb = f.connect(), later = f.open(laterDb)
  assert.throws(() => later.syncOidc(batch(start + 50))); assert.equal(later.generation(), 1)
  const refreshedAt = start + maxAge + 101
  later.syncOidc(batch(refreshedAt)); assert.equal(later.generation(), 2)
  const refreshed = later.resolve(identity)
  assert.equal(refreshed.syncedAt, refreshedAt)
  assert.throws(() => later.syncOidc(batch(refreshedAt))); assert.equal(later.generation(), 2)
  f.clock.now = refreshedAt - 1; assertNoPrincipal(later)
  assert.throws(() => later.syncOidc(batch(refreshedAt - 1)))
  assert.throws(() => later.generation())
  f.clock.now = refreshedAt
  assert.throws(() => later.generation())
  laterDb.close()
  const reclaimed = f.open(f.connect())
  assert.equal(reclaimed.generation(), 2)
  assertFreshRevision(reclaimed.resolve(identity), refreshed)
})

test('read-only and invalid syncs roll back without partial state or raw remnants', t => {
  const f = fixture(t), db = f.connect()
  const directory = f.open(db, { initialize: true })
  directory.syncOidc(batch(start)); const original = directory.resolve(identity)
  const sentinel = 'synthetic-unrecognized-subject-rollback'
  f.clock.now = start + 10
  assert.throws(() => directory.syncOidc(batch(start + 10, [
    active, { subject: sentinel, active: true }, { subject: 'bad', active: 'yes' },
  ])))
  assert.equal(directory.generation(), 1); assert.deepEqual(directory.resolve(identity), original)
  f.clock.now = start + 20; db.exec('PRAGMA query_only = ON')
  assert.throws(() => directory.syncOidc(batch(start + 20, [active, { subject: sentinel, active: true }])))
  db.exec('PRAGMA query_only = OFF'); assert.equal(db.isTransaction, false); db.close()
  const reopenedDb = f.connect(), reopened = f.open(reopenedDb)
  const reopenedPrincipal = reopened.resolve(identity)
  assert.equal(reopened.generation(), 1); assertFreshRevision(reopenedPrincipal, original)
  assert.ok(!dump(reopenedDb).includes(sentinel))
  reopened.syncOidc(batch(start + 20, [active])); assert.equal(reopened.generation(), 2)
  assert.deepEqual(reopened.resolve(identity), { ...reopenedPrincipal, syncedAt: start + 20 })
  assert.ok(!dump(reopenedDb).includes(sentinel))
})

test('foreign schema, malformed database and corrupted rows fail closed', t => {
  const f = fixture(t), foreignDb = f.connect(join(f.dir, 'foreign.sqlite'))
  foreignDb.exec("CREATE TABLE synthetic_foreign (value TEXT); INSERT INTO synthetic_foreign VALUES ('foreign-sentinel')")
  assert.throws(() => f.open(foreignDb, { initialize: true }))
  assert.equal(foreignDb.prepare('SELECT value FROM synthetic_foreign').get().value, 'foreign-sentinel')
  foreignDb.close()
  const badPath = join(f.dir, 'malformed.sqlite')
  writeFileSync(badPath, 'synthetic malformed sqlite file 798')
  assert.throws(() => {
    const bad = new DatabaseSync(badPath)
    try { f.open(bad, { initialize: true }) } finally { if (bad.isOpen) bad.close() }
  })
  const goodDb = f.connect(), good = f.open(goodDb, { initialize: true })
  good.syncOidc(batch(start)); goodDb.close()
  const tamperDb = f.connect(), tables = userTables(tamperDb)
  assert.ok(tables.length > 0)
  for (const table of tables) tamperDb.exec(`DELETE FROM ${q(table)}`)
  tamperDb.close()
  const damagedDb = f.connect(), opened = outcome(() => f.open(damagedDb))
  if (opened.threw) assert.equal(damagedDb.isTransaction, false)
  else assertNoPrincipal(opened.value)
})
