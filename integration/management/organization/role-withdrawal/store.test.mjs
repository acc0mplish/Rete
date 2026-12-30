import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { openWithdrawalStore } from './store.mjs'

const organizationId = 'synthetic-org'
const issuer = 'https://issuer.synthetic.invalid'
const subject = 'synthetic-subject'
const actorId = 'synthetic-admin'
const memberId = 'synthetic-viewer'
const checkedAt = 1_800_000_000_000
const targetKeyFor = (organization, member, iss, sub) => createHash('sha256')
  .update(JSON.stringify([organization, member, iss, sub])).digest('hex')
const targetKey = targetKeyFor(organizationId, memberId, issuer, subject)
const change = (overrides = {}) => ({
  actorId, memberId, targetKey, permission: 'device.read', checkedAt, ...overrides,
})

function denied(error) {
  assert.equal(error?.code, 'organization-role-denied')
  assert.ok(Number.isInteger(error?.status))
  return true
}

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'rete-role-withdrawal-'))
  const filename = join(dir, 'role-withdrawal.sqlite')
  const connections = new Set()
  t.after(() => {
    for (const db of connections) if (db.isOpen) db.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const connect = () => {
    const db = new DatabaseSync(filename)
    connections.add(db)
    return db
  }
  const open = (db, options = {}) => openWithdrawalStore(db, { organizationId, ...options })
  return { filename, connect, open }
}

test('inserts survive reopening with exact minimized audit rows', t => {
  const f = fixture(t), db = f.connect()
  const store = f.open(db, { initialize: true })
  assert.ok(Object.isFrozen(store))
  const empty = store.read()
  assert.ok(Object.isFrozen(empty) && Object.isFrozen(empty.events))
  assert.deepEqual(empty, { generation: 0, events: [] })
  const row = store.append(0, change())
  assert.ok(Object.isFrozen(row))
  assert.equal(Object.getPrototypeOf(row), Object.prototype)
  const expected = { sequence: 1, actorId, memberId, targetKey,
    permission: 'device.read', checkedAt }
  assert.deepEqual(row, expected)
  const snapshot = store.read()
  assert.ok(Object.isFrozen(snapshot) && Object.isFrozen(snapshot.events) &&
    Object.isFrozen(snapshot.events[0]))
  assert.deepEqual(snapshot, { generation: 1, events: [expected] })
  db.close()
  const raw = readFileSync(f.filename).toString('latin1')
  assert.ok(raw.includes(targetKey))
  for (const secret of [issuer, subject, 'cookie=', 'Bearer ']) {
    assert.ok(!raw.includes(secret))
  }
  assert.deepEqual(f.open(f.connect()).read(), snapshot)
})

test('invalid IDs, events, permissions and organizations fail closed', t => {
  const f = fixture(t), db = f.connect()
  const store = f.open(db, { initialize: true })
  const invalid = [
    null, [], { ...change(), cookie: 'synthetic-cookie' },
    change({ actorId: '' }), change({ actorId: 'bad id' }), change({ actorId: 'a'.repeat(65) }),
    change({ actorId: 123 }), change({ memberId: 'bad.id' }), change({ memberId: actorId }),
    change({ targetKey: 'A'.repeat(64) }), change({ targetKey: 'a'.repeat(63) }),
    change({ targetKey: 'g'.repeat(64) }),
    change({ permission: 'member.read' }), change({ permission: 'role.manage' }),
    change({ checkedAt: 0 }), change({ checkedAt: -1 }), change({ checkedAt: 1.5 }),
    change({ checkedAt: '1800000000000' }), change({ checkedAt: Number.MAX_SAFE_INTEGER + 1 }),
  ]
  for (const entry of invalid) assert.throws(() => store.append(0, entry), denied)
  for (const generation of [-1, 0.5, '0', 1, null, undefined]) {
    assert.throws(() => store.append(generation, change()), denied)
  }
  assert.deepEqual(store.read(), { generation: 0, events: [] })
  assert.throws(() => f.open(f.connect(), { organizationId: 'other-synthetic-org' }), denied)
  assert.throws(() => f.open(f.connect(), { organizationId: 'bad org' }), denied)
  assert.deepEqual(store.read(), { generation: 0, events: [] })
})

test('appends enforce contiguous generations, eligible grants and unique targets', t => {
  const f = fixture(t), store = f.open(f.connect(), { initialize: true })
  const first = store.append(0, change())
  assert.equal(first.sequence, 1)
  assert.throws(() => store.append(1, change({ checkedAt: checkedAt + 1 })), denied)
  assert.throws(() => store.append(0, change({ permission: 'export' })), denied)
  assert.throws(() => store.append(1, change({ permission: 'export', checkedAt: checkedAt - 1 })), denied)
  assert.deepEqual(store.read(), { generation: 1, events: [first] })
  let generation = 1, sequence = 1
  for (const permission of ['export', 'session.run', 'member.assign', 'member.edit',
    'policy.release', 'request.approve']) {
    const row = store.append(generation, change({ permission, checkedAt }))
    assert.equal(row.sequence, ++sequence)
    assert.equal(row.permission, permission)
    generation++
  }
  const otherKey = targetKeyFor(organizationId, memberId, issuer, 'other-synthetic-subject')
  const other = store.append(generation, change({ targetKey: otherKey, checkedAt }))
  assert.equal(other.sequence, 8)
  const snapshot = store.read()
  assert.equal(snapshot.generation, 8)
  assert.deepEqual(snapshot.events.map(row => row.sequence), [1, 2, 3, 4, 5, 6, 7, 8])
})

test('competing handles reject stale writers and failed writes keep the prior snapshot', t => {
  const f = fixture(t)
  const leftDb = f.connect(), left = f.open(leftDb, { initialize: true })
  const rightDb = f.connect(), right = f.open(rightDb)
  const first = left.append(0, change())
  assert.equal(right.read().generation, 1)
  const second = right.append(1, change({ permission: 'export', checkedAt: checkedAt + 10 }))
  assert.equal(second.sequence, 2)
  assert.throws(() => left.append(1,
    change({ permission: 'session.run', checkedAt: checkedAt + 20 })), denied)
  const prior = right.read()
  assert.deepEqual(prior, { generation: 2, events: [first, second] })
  assert.deepEqual(left.read(), prior)
  rightDb.exec('PRAGMA query_only = ON')
  assert.throws(() => right.append(2,
    change({ permission: 'session.run', checkedAt: checkedAt + 20 })), denied)
  assert.equal(rightDb.isTransaction, false)
  rightDb.exec('PRAGMA query_only = OFF')
  assert.deepEqual(right.read(), prior)
  rightDb.close()
  const reopened = f.open(f.connect())
  assert.deepEqual(reopened.read(), prior)
  assert.equal(reopened.append(2,
    change({ permission: 'session.run', checkedAt: checkedAt + 20 })).sequence, 3)
})

test('minimum generation rejects an older store and accepts the exact boundary', t => {
  const f = fixture(t), db = f.connect()
  const store = f.open(db, { initialize: true })
  store.append(0, change())
  store.append(1, change({ permission: 'export', checkedAt: checkedAt + 1 }))
  const prior = store.read()
  db.close()
  assert.throws(() => f.open(f.connect(), { minimumGeneration: 3 }), denied)
  assert.throws(() => f.open(f.connect(), { minimumGeneration: -1 }), denied)
  assert.throws(() => f.open(f.connect(), { minimumGeneration: 1.5 }), denied)
  assert.deepEqual(f.open(f.connect(), { minimumGeneration: 2 }).read(), prior)
})
