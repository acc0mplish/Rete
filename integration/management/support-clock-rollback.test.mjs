import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createSyntheticSupport } from './registry/support-session.mjs'

function fixture(t, expiresAt = 200_000) {
  const dir = mkdtempSync(join(tmpdir(), 'rete-clock-'))
  const path = join(dir, 'support.sqlite')
  let db = new DatabaseSync(path)
  t.after(() => {
    db.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const identity = { organizationId: 'org', generation: 1 }
  const operator = { ...identity, kind: 'operator', id: 'op', siteIds: new Set(['west']) }
  const host = { ...identity, kind: 'host', id: 'host' }
  const action = { userId: 'user', hostId: host.id, operation: 'assist', parameters: {} }
  const sessions = ['a', 'b'].map(id => ({
    id, siteId: 'west', transport: 'direct', operatorId: operator.id, hostId: host.id, userId: action.userId,
    grant: { id: 'grant', expiresAt, operations: ['assist'] },
  }))
  const time = { wall: 1000, tick: 0 }
  const monotonicNow = () => time.tick
  const open = (source = monotonicNow) => createSyntheticSupport({
    db, ...identity, sessions, now: () => time.wall, monotonicNow: source,
  })
  let api = open()
  return {
    db, time, api, operator,
    reopen() {
      db.close()
      db = new DatabaseSync(path)
      api = open()
    },
    issue: (session = 'a') => api.requestConsent(operator, session, action).id,
    approve: id => api.decideConsent(host, 'a', id, action, 'approve'),
    consume: id => api.consumeConsent(operator, 'a', id, action),
  }
}

test('an observed rollback retires approval after wall recovery and reopen', t => {
  const f = fixture(t)
  const old = f.issue()
  f.approve(old)
  Object.assign(f.time, { wall: 900, tick: 1 })
  assert.throws(() => f.consume(old), { code: 'consent-expired' })
  f.reopen()
  Object.assign(f.time, { wall: 1001, tick: 2 })
  assert.throws(() => f.consume(old), { code: 'consent-expired' })
  const fresh = f.issue()
  f.approve(fresh)
  assert.deepEqual(f.consume(fresh), { state: 'consumed' })
})

test('grant deadline observed with an invalid tick cannot be undone', t => {
  const f = fixture(t, 30_000)
  const old = f.issue()
  f.approve(old)
  Object.assign(f.time, { wall: 30_000, tick: NaN })
  assert.throws(() => f.consume(old), { code: 'clock-unavailable' })
  f.reopen()
  Object.assign(f.time, { wall: 29_000, tick: 11 })
  assert.throws(() => f.consume(old), { code: 'consent-expired' })
  assert.throws(() => f.issue(), { code: 'consent-expired' })
})

test('a recovered tick permits fresh consent only under a live grant', t => {
  const f = fixture(t)
  const old = f.issue()
  f.approve(old)
  Object.assign(f.time, { wall: 30_000, tick: NaN })
  assert.throws(() => f.consume(old), { code: 'clock-unavailable' })
  f.reopen()
  Object.assign(f.time, { wall: 30_001, tick: 11 })
  assert.throws(() => f.consume(old), { code: 'consent-expired' })
  const fresh = f.issue()
  f.approve(fresh)
  assert.deepEqual(f.consume(fresh), { state: 'consumed' })
})

for (const fault of [
  "BEFORE INSERT ON support_consent BEGIN SELECT RAISE(ROLLBACK, 'lost write'); END",
  'BEFORE UPDATE ON support_clock BEGIN SELECT RAISE(IGNORE); END',
]) {
  test(`failed observation invalidates outstanding consent even with the same clock: ${fault}`, t => {
    const f = fixture(t)
    const pending = f.issue()
    const approved = f.issue()
    const consumed = f.issue()
    f.approve(approved)
    f.approve(consumed)
    f.consume(consumed)
    f.time.wall = 61_000
    f.db.exec(`CREATE TEMP TRIGGER fault ${fault}`)
    assert.throws(() => f.issue('b'), { code: 'evidence-unavailable' })
    f.reopen()
    f.time.wall = 60_000
    assert.throws(() => f.consume(approved), { code: 'consent-expired' })
    assert.throws(() => f.approve(pending), { code: 'consent-expired' })
    assert.throws(() => f.consume(consumed), { code: 'consent-consumed' })
    assert.throws(() => f.issue(), { code: 'consent-expired' })
    f.time.wall = 61_000
    const fresh = f.issue()
    f.approve(fresh)
    assert.deepEqual(f.consume(fresh), { state: 'consumed' })
  })
}

test('an uncertain write retires even an otherwise live approval', t => {
  const f = fixture(t)
  const old = f.issue()
  f.approve(old)
  f.time.wall = 2000
  f.db.exec('CREATE TEMP TRIGGER fault BEFORE UPDATE ON support_clock BEGIN SELECT RAISE(IGNORE); END')
  assert.throws(() => f.consume(old), { code: 'evidence-unavailable' })
  f.reopen()
  f.time.wall = 2100
  assert.throws(() => f.consume(old), { code: 'consent-expired' })
})

test('first failed observation preserves expiry across reopen without affecting another store', t => {
  const f = fixture(t, 30_000)
  f.time.wall = 30_000
  f.db.exec('CREATE TRIGGER fault BEFORE UPDATE ON support_clock BEGIN SELECT RAISE(IGNORE); END')
  assert.throws(() => f.issue(), { code: 'evidence-unavailable' })
  f.db.exec('DROP TRIGGER fault')
  const other = fixture(t, 30_000)
  other.time.wall = 29_000
  const fresh = other.issue()
  other.approve(fresh)
  assert.deepEqual(other.consume(fresh), { state: 'consumed' })
  f.reopen()
  f.time.wall = 29_000
  assert.throws(() => f.issue(), { code: 'consent-expired' })
  assert.throws(() => f.issue(), { code: 'consent-expired' })
})

for (const failedWrite of [false, true]) {
  test(`first invalid tick has no uptime anchor after reopen, failed write=${failedWrite}`, t => {
    const f = fixture(t)
    f.time.tick = NaN
    if (failedWrite) {
      f.db.exec('CREATE TEMP TRIGGER fault BEFORE UPDATE ON support_clock BEGIN SELECT RAISE(IGNORE); END')
    }
    assert.throws(() => f.issue(), { code: failedWrite ? 'evidence-unavailable' : 'clock-unavailable' })
    f.reopen()
    Object.assign(f.time, { wall: 1001, tick: 300_000 })
    const fresh = f.issue()
    f.approve(fresh)
    assert.deepEqual(f.consume(fresh), { state: 'consumed' })
    f.time.tick += 200_000 - 1001
    assert.throws(() => f.issue(), { code: 'consent-expired' })
  })
}

test('first invalid tick still preserves a grant deadline seen on the wall clock', t => {
  const f = fixture(t)
  Object.assign(f.time, { wall: 200_000, tick: NaN })
  assert.throws(() => f.issue(), { code: 'clock-unavailable' })
  f.reopen()
  Object.assign(f.time, { wall: 1001, tick: 300_000 })
  assert.throws(() => f.issue(), { code: 'consent-expired' })
  f.time.wall = 200_000
  assert.throws(() => f.issue(), { code: 'consent-expired' })
})

for (const deadline of [30_000, 31_000, 40_000]) {
  test(`repeated bad ticks preserve independent wall and elapsed floors at ${deadline}`, t => {
    const f = fixture(t, deadline)
    f.time.tick = 100
    const old = f.issue()
    f.approve(old)
    for (const [wall, tick] of [[20_000, NaN], [30_000, 99], [25_000, -1]]) {
      Object.assign(f.time, { wall, tick })
      assert.throws(() => f.consume(old), { code: 'clock-unavailable' })
      f.reopen()
    }
    Object.assign(f.time, { wall: 29_999, tick: 30_100 })
    assert.throws(() => f.issue(), { code: 'consent-expired' })
    f.time.wall = 30_000
    assert.throws(() => f.consume(old), { code: 'consent-expired' })
    if (deadline <= 31_000) {
      assert.throws(() => f.issue(), { code: 'consent-expired' })
      return
    }
    const fresh = f.issue()
    f.approve(fresh)
    assert.deepEqual(f.consume(fresh), { state: 'consumed' })
    f.time.tick += 9000
    assert.throws(() => f.issue(), { code: 'consent-expired' })
  })
}
