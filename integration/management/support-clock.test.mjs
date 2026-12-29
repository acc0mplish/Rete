import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { createSyntheticSupport } from './registry/support-session.mjs'

function fixture(t) {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  const identity = { organizationId: 'org', generation: 1 }
  const operator = { ...identity, kind: 'operator', id: 'op', siteIds: new Set(['west']) }
  const host = { ...identity, kind: 'host', id: 'host' }
  const action = { userId: 'user', hostId: host.id, operation: 'assist', parameters: {} }
  const sessions = ['a', 'b'].map(id => ({
    id, siteId: 'west', transport: 'direct', operatorId: operator.id, hostId: host.id, userId: action.userId,
    grant: { id: 'grant', expiresAt: 200_000, operations: ['assist'] },
  }))
  const time = { wall: 1000, tick: 0 }
  const monotonicNow = () => time.tick
  const open = (source = monotonicNow) => createSyntheticSupport({
    db, ...identity, sessions, now: () => time.wall, monotonicNow: source,
  })
  let api = open()
  return {
    db, time, api, operator,
    reopen(source) { api = open(source) },
    issue: (session = 'a') => api.requestConsent(operator, session, action).id,
    approve: id => api.decideConsent(host, 'a', id, action, 'approve'),
    consume: id => api.consumeConsent(operator, 'a', id, action),
  }
}

test('another session advances the persistent authority deadline across a wall rollback', t => {
  const f = fixture(t)
  const id = f.issue()
  f.approve(id)
  f.time.wall = 61_000
  f.issue('b')
  f.reopen()
  f.time.wall = 60_000
  assert.throws(() => f.consume(id), { code: 'consent-expired' })
  assert.throws(() => f.issue(), { code: 'consent-expired' })
})

for (const approved of [false, true]) {
  test(`monotonic elapsed expires ${approved ? 'approved' : 'pending'} consent without intervening reads`, t => {
    const f = fixture(t)
    const id = f.issue()
    if (approved) f.approve(id)
    f.time.tick = 61_000
    f.time.wall = 32_000
    assert.throws(() => approved ? f.consume(id) : f.approve(id), { code: 'consent-expired' })
    assert.equal(f.api.canReconnect(f.operator, 'a'), true)
    assert.equal(f.api.listSessions(f.operator)[0].state, 'active')
  })
}

test('a different clock origin cannot validate old proofs or erase consumption', t => {
  const f = fixture(t)
  const pending = f.issue()
  const approved = f.issue()
  const consumed = f.issue()
  f.approve(approved)
  f.approve(consumed)
  f.consume(consumed)
  f.reopen(() => 0)
  assert.throws(() => f.approve(pending), { code: 'consent-expired' })
  assert.throws(() => f.consume(approved), { code: 'consent-expired' })
  assert.throws(() => f.consume(consumed), { code: 'consent-consumed' })
  const fresh = f.issue()
  f.approve(fresh)
  assert.deepEqual(f.consume(fresh), { state: 'consumed' })
  f.reopen()
  assert.throws(() => f.consume(approved), { code: 'consent-expired' })
})

test('invalid or regressing monotonic time blocks approvals', t => {
  const f = fixture(t)
  f.time.tick = 10
  const id = f.issue()
  for (const tick of [9, NaN, -1, Infinity, null]) {
    f.time.tick = tick
    assert.throws(() => f.approve(id), { code: 'clock-unavailable' })
  }
})

test('ignored writes and after-trigger rewrites cannot publish consent', t => {
  const f = fixture(t)
  for (const [event, body] of [
    ['BEFORE UPDATE ON support_clock', 'SELECT RAISE(IGNORE)'],
    ['BEFORE INSERT ON support_consent', 'SELECT RAISE(IGNORE)'],
    ['AFTER INSERT ON support_consent', "UPDATE support_consent SET state = 'approved'"],
  ]) {
    f.db.exec(`CREATE TEMP TRIGGER fault ${event} BEGIN ${body}; END`)
    assert.throws(() => f.issue(), { code: 'evidence-unavailable' })
    assert.equal(f.db.prepare('SELECT count(*) AS n FROM support_consent').get().n, 0)
    f.db.exec('DROP TRIGGER fault')
  }
  const id = f.issue()
  f.db.exec(`CREATE TEMP TRIGGER undo AFTER UPDATE ON support_consent WHEN NEW.state = 'approved'
    BEGIN UPDATE support_consent SET state = OLD.state WHERE id = NEW.id AND state <> OLD.state; END`)
  assert.throws(() => f.approve(id), { code: 'evidence-unavailable' })
  assert.throws(() => f.consume(id), { code: 'consent-pending' })
})

test('lost clock evidence blocks live proofs and leaves consumed receipts readable', t => {
  const f = fixture(t)
  const pending = f.issue()
  const consumed = f.issue()
  f.approve(consumed)
  f.consume(consumed)
  f.db.exec('DELETE FROM support_clock')
  f.reopen()
  assert.throws(() => f.approve(pending), { code: 'clock-unavailable' })
  assert.throws(() => f.issue(), { code: 'clock-unavailable' })
  assert.throws(() => f.consume(consumed), { code: 'consent-consumed' })
})

test('proofs missing a live epoch cannot be approved or consumed', t => {
  const f = fixture(t)
  const pending = f.issue()
  const approved = f.issue()
  f.approve(approved)
  f.db.exec("UPDATE support_consent SET request = json_remove(request, '$.epoch')")
  assert.throws(() => f.approve(pending), { code: 'consent-expired' })
  assert.throws(() => f.consume(approved), { code: 'consent-expired' })
})

test('an ignored insert cannot roll back the observed deadline of another proof', t => {
  const f = fixture(t)
  const id = f.issue()
  f.approve(id)
  f.time.wall = 61_000
  f.db.exec('CREATE TEMP TRIGGER fault BEFORE INSERT ON support_consent BEGIN SELECT RAISE(IGNORE); END')
  assert.throws(() => f.issue('b'), { code: 'evidence-unavailable' })
  f.time.wall = 60_000
  f.reopen()
  assert.throws(() => f.consume(id), { code: 'consent-expired' })
})
