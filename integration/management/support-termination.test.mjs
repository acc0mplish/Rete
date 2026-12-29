import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { createSyntheticSupport } from './registry/support-session.mjs'

const identity = { organizationId: 'synthetic', generation: 1 }
const operator = { ...identity, kind: 'operator', id: 'assigned', siteIds: new Set(['west']) }
const host = { ...identity, kind: 'host', id: 'host' }
const sessions = ['direct', 'relay'].map(transport => ({
  id: transport, siteId: 'west', transport, hostId: host.id, operatorId: operator.id, userId: 'user',
  grant: { id: 'grant', expiresAt: 90_000, operations: ['assist'] },
}))
const create = (db, options = {}) => createSyntheticSupport({
  db, ...identity, sessions, now: () => 1000, ...options,
})

test('direct and relay list, offline stop, partial cleanup and scoped consent', t => {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  const support = create(db)
  const action = { userId: 'user', hostId: 'host', operation: 'assist', parameters: {} }
  const consent = support.requestConsent(operator, 'relay', action)
  support.decideConsent(host, 'relay', consent.id, action, 'approve')
  assert.deepEqual(support.listSessions(operator).map(row => [row.transport, row.state]),
    [['direct', 'active'], ['relay', 'active']])
  assert.deepEqual(support.listSessions(operator, { transport: 'direct' }).map(row => row.id), ['direct'])

  const { id } = support.requestStop(operator, 'relay')
  assert.equal(support.canReconnect(operator, 'relay'), false)
  support.markUnreached(operator, 'relay', id)
  const [offline] = support.listSessions(operator, { transport: 'relay' })
  assert.equal(offline.reason, 'host-unavailable')
  assert.equal(offline.state, 'unreached')
  assert.deepEqual(offline.cleanup, { input: 'pending', transfer: 'pending', grant: 'pending' })
  assert.throws(() => support.consumeConsent(operator, 'relay', consent.id, action), { code: 'session-stopping' })
  assert.throws(() => support.receiveStop({ ...host, id: 'old-host' }, 'relay', id), { code: 'not-found' })
  assert.throws(() => support.receiveStop(host, 'direct', id), { code: 'not-found' })

  const partial = support.receiveStop(host, 'relay', id, 'input')
  assert.equal(partial.receipt, null)
  assert.throws(() => support.confirmStop(operator, 'relay', partial), { code: 'unverified-stop' })
  const [, progress] = support.listSessions(operator)
  assert.equal(progress.reason, 'cleanup-incomplete')
  assert.deepEqual(progress.cleanup, { input: 'confirmed', transfer: 'pending', grant: 'pending' })
  assert.deepEqual(support.hostActivity(host, 'relay'), { input: false, transfer: true })
  assert.deepEqual(support.hostActivity(host, 'direct'), { input: true, transfer: true })

  const reply = support.receiveStop(host, 'relay', id)
  assert.equal(support.listSessions(operator)[1].reason, 'awaiting-receipt')
  assert.throws(() => support.confirmStop({ ...operator, id: 'old-owner' }, 'relay', reply), { code: 'not-found' })
  assert.throws(() => support.confirmStop(operator, 'relay', { ...reply, receipt: 'wrong' }),
    { code: 'unverified-stop' })
  assert.equal(support.confirmStop(operator, 'relay', reply).state, 'terminated')
  assert.deepEqual(support.listSessions(operator)[1].cleanup,
    { input: 'confirmed', transfer: 'confirmed', grant: 'confirmed' })
})

test('a new generation fences stale ownership and old receipts', t => {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  const old = create(db)
  const { id } = old.requestStop(operator, 'relay')
  const reply = old.receiveStop(host, 'relay', id)
  const current = create(db, { generation: 2, sessions: sessions.map(session => ({
    ...session, operatorId: 'replacement',
  })) })
  const replacement = { ...operator, generation: 2, id: 'replacement' }
  assert.throws(() => old.confirmStop(operator, 'relay', reply), { code: 'stale-organization' })
  assert.throws(() => current.requestStop({ ...operator, generation: 2 }, 'relay'), { code: 'not-found' })
  assert.throws(() => current.confirmStop(replacement, 'relay', reply), { code: 'not-found' })
  assert.equal(current.canReconnect(replacement, 'relay'), true)
})

test('legacy receipt requires current component evidence', t => {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  const support = create(db)
  const legacy = { stopId: 'old-stop', receipt: 'old-receipt' }
  db.prepare('UPDATE support_session SET state = ? WHERE id = ?').run(JSON.stringify({
    input: false, transfer: false,
    stop: { id: legacy.stopId, state: 'terminated', receipt: legacy.receipt },
  }), 'relay')
  assert.equal(support.canReconnect(operator, 'relay'), false)
  assert.equal(support.listSessions(operator)[1].state, 'pending')
  assert.throws(() => support.confirmStop(operator, 'relay', legacy), { code: 'unverified-stop' })
  const receipt = support.receiveStop(host, 'relay', legacy.stopId)
  assert.notEqual(receipt.receipt, legacy.receipt)
  assert.equal(support.confirmStop(operator, 'relay', receipt).state, 'terminated')
})
