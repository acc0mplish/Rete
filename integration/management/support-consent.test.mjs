import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { createSyntheticSupport } from './registry/support-session.mjs'

function fixture(t, expiresAt = 100_000) {
  const directory = mkdtempSync(join(tmpdir(), 'rete-support-consent-'))
  const path = join(directory, 'synthetic.sqlite')
  const identity = { organizationId: 'synthetic', generation: 1 }
  const operator = { ...identity, kind: 'operator', id: 'operator', siteIds: new Set(['site']) }
  const host = { ...identity, kind: 'host', id: 'host' }
  const session = {
    id: 'session', siteId: 'site', transport: 'direct', operatorId: operator.id, hostId: host.id, userId: 'user',
    grant: { id: 'grant', expiresAt, operations: ['assist', 'observe'] },
  }
  const action = { userId: 'user', hostId: 'host', operation: 'assist', parameters: { mode: 'view', count: 1 } }
  let now = 1000
  let db
  const restart = () => {
    db?.close()
    db = new DatabaseSync(path)
    return createSyntheticSupport({
      db, ...identity, sessions: [session, { ...session, id: 'alternate' }], now: () => now,
    })
  }
  t.after(() => {
    db?.close()
    rmSync(directory, { recursive: true, force: true })
  })
  return { support: restart(), restart, operator, host, action, setTime: time => { now = time } }
}

test('consumption binds the exact action and survives reopening the synthetic database', t => {
  const { support, restart, operator, host, action } = fixture(t)
  const { id, expiresAt } = support.requestConsent(operator, 'session', action)
  assert.equal(expiresAt, 61_000)
  assert.throws(() => support.consumeConsent(operator, 'session', id, action), { code: 'consent-pending' })
  assert.throws(() => support.decideConsent({ ...host, id: 'wrong' }, 'session', id, action, 'approve'),
    { code: 'not-found' })
  assert.throws(() => support.decideConsent({ ...host, organizationId: 'other' }, 'session', id, action, 'approve'),
    { code: 'not-found' })
  assert.throws(() => support.decideConsent(host, 'session', id, { ...action, operation: 'observe' }, 'approve'),
    { code: 'not-found' })
  assert.deepEqual(support.decideConsent(host, 'session', id, action, 'approve'), { state: 'approved' })

  for (const [changed, code] of [
    [{ ...action, userId: 'other' }, 'action-out-of-scope'],
    [{ ...action, hostId: 'other' }, 'action-out-of-scope'],
    [{ ...action, operation: 'observe' }, 'not-found'],
    [{ ...action, parameters: { ...action.parameters, count: '1' } }, 'not-found'],
  ]) {
    assert.throws(() => support.consumeConsent(operator, 'session', id, changed), { code })
  }
  assert.throws(() => support.consumeConsent(operator, 'alternate', id, action), { code: 'not-found' })
  assert.throws(() => support.consumeConsent({ ...operator, id: 'wrong' }, 'session', id, action),
    { code: 'not-found' })
  const reordered = { ...action, parameters: { count: 1, mode: 'view' } }
  assert.deepEqual(restart().consumeConsent(operator, 'session', id, reordered), { state: 'consumed' })
  assert.throws(() => restart().consumeConsent(operator, 'session', id, action), { code: 'consent-consumed' })
})

test('host veto overrides approval and persists through restart', t => {
  const { support, restart, operator, host, action } = fixture(t)
  const { id } = support.requestConsent(operator, 'session', action)
  support.decideConsent(host, 'session', id, action, 'approve')
  assert.deepEqual(support.decideConsent(host, 'session', id, action, 'deny'), { state: 'denied' })
  const reopened = restart()
  assert.throws(() => reopened.decideConsent(host, 'session', id, action, 'approve'), { code: 'host-denied' })
  assert.throws(() => reopened.consumeConsent(operator, 'session', id, action), { code: 'host-denied' })
})

for (const [grantExpiry, deadline] of [[30_000, 30_000], [100_000, 61_000]]) {
  for (const state of ['pending', 'approved']) {
    test(`${state} expiry at ${deadline} survives restart and clock rollback`, t => {
      const { support, restart, operator, host, action, setTime } = fixture(t, grantExpiry)
      const { id } = support.requestConsent(operator, 'session', action)
      const approve = api => api.decideConsent(host, 'session', id, action, 'approve')
      if (state === 'approved') approve(support)
      const attempt = state === 'pending' ? approve : api => api.consumeConsent(operator, 'session', id, action)
      setTime(deadline)
      assert.throws(() => attempt(support), { code: 'consent-expired' })
      const reopened = restart()
      setTime(deadline - 1000)
      assert.throws(() => attempt(reopened), { code: 'consent-expired' })
      assert.deepEqual(reopened.decideConsent(host, 'session', id, action, 'deny'), { state: 'denied' })
      assert.throws(() => attempt(reopened), { code: 'host-denied' })
      setTime(deadline + 1)
      const fresh = () => reopened.requestConsent(operator, 'session', action)
      if (deadline === grantExpiry) {
        assert.throws(fresh, { code: 'consent-expired' })
      } else {
        assert.equal(reopened.canReconnect(operator, 'session'), true)
        assert.equal(fresh().expiresAt, grantExpiry)
      }
    })
  }

  test(`consent expires at the exclusive deadline ${deadline}`, t => {
    const { support, operator, host, action, setTime } = fixture(t, grantExpiry)
    const pending = support.requestConsent(operator, 'session', action)
    const approved = support.requestConsent(operator, 'session', action)
    assert.equal(pending.expiresAt, deadline)
    setTime(deadline - 1)
    support.decideConsent(host, 'session', approved.id, action, 'approve')
    setTime(deadline)
    assert.throws(() => support.decideConsent(host, 'session', pending.id, action, 'approve'),
      { code: 'consent-expired' })
    assert.throws(() => support.consumeConsent(operator, 'session', approved.id, action), { code: 'consent-expired' })
  })
}

test('invalid clocks block issuance, approval and consumption while preserving host veto', t => {
  const { support, operator, host, action, setTime } = fixture(t)
  const pending = support.requestConsent(operator, 'session', action)
  const approved = support.requestConsent(operator, 'session', action)
  support.decideConsent(host, 'session', approved.id, action, 'approve')
  const consume = () => support.consumeConsent(operator, 'session', approved.id, action)
  for (const time of [NaN, Infinity, -1, 1.5, Number.MAX_SAFE_INTEGER, '1000', null]) {
    setTime(time)
    assert.throws(() => support.requestConsent(operator, 'session', action), { code: 'clock-unavailable' })
    assert.throws(() => support.decideConsent(host, 'session', pending.id, action, 'approve'),
      { code: 'clock-unavailable' })
    assert.throws(consume, { code: 'clock-unavailable' })
  }
  assert.deepEqual(support.decideConsent(host, 'session', approved.id, action, 'deny'), { state: 'denied' })
  assert.throws(consume, { code: 'host-denied' })
})
