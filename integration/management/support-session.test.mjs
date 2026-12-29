import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { createSyntheticSupport } from './registry/support-session.mjs'

test('stop blocks reconnect first and only a verified host receipt confirms termination', t => {
  const directory = mkdtempSync(join(tmpdir(), 'rete-support-session-'))
  const path = join(directory, 'synthetic.sqlite')
  const identity = { organizationId: 'synthetic', generation: 1 }
  const operator = { ...identity, kind: 'operator', id: 'assigned', siteIds: new Set(['site']) }
  const host = { ...identity, kind: 'host', id: 'host' }
  const session = {
    id: 'session', siteId: 'site', transport: 'relay', operatorId: operator.id, hostId: host.id, userId: 'user',
    grant: { id: 'grant', expiresAt: 60_000, operations: ['assist'] },
  }
  const action = { userId: 'user', hostId: 'host', operation: 'assist', parameters: {} }
  let db
  function restart() {
    db?.close()
    db = new DatabaseSync(path)
    return createSyntheticSupport({ db, ...identity, sessions: [session], now: () => 1000 })
  }
  t.after(() => {
    db?.close()
    rmSync(directory, { recursive: true, force: true })
  })

  let support = restart()
  const pending = support.requestConsent(operator, 'session', action)
  const approved = support.requestConsent(operator, 'session', action)
  support.decideConsent(host, 'session', approved.id, action, 'approve')
  assert.equal(support.canReconnect(operator, 'session'), true)
  assert.deepEqual(support.hostActivity(host, 'session'), { input: true, transfer: true })
  const stop = support.requestStop(operator, 'session')
  assert.equal(stop.state, 'pending')
  assert.equal(support.canReconnect(operator, 'session'), false)
  assert.deepEqual(support.hostActivity(host, 'session'), { input: true, transfer: true })
  assert.throws(() => support.confirmStop(operator, 'session', { stopId: stop.id, receipt: null }),
    { code: 'unverified-stop' })
  assert.equal(support.markUnreached(operator, 'session', stop.id).state, 'unreached')

  support = restart()
  assert.equal(support.canReconnect(operator, 'session'), false)
  assert.deepEqual(support.requestStop(operator, 'session'), { id: stop.id, state: 'unreached' })
  assert.throws(() => support.decideConsent(host, 'session', pending.id, action, 'approve'),
    { code: 'session-stopping' })
  assert.throws(() => support.consumeConsent(operator, 'session', approved.id, action),
    { code: 'session-stopping' })
  assert.throws(() => support.receiveStop({ ...host, organizationId: 'other' }, 'session', stop.id),
    { code: 'not-found' })
  assert.throws(() => support.receiveStop(host, 'session', 'older-stop'), { code: 'not-found' })
  assert.deepEqual(support.hostActivity(host, 'session'), { input: true, transfer: true })

  db.exec(`
    CREATE TEMP TRIGGER reject_host_stop BEFORE UPDATE ON support_session
    BEGIN SELECT RAISE(ABORT, 'synthetic write failure'); END;
  `)
  assert.throws(() => support.receiveStop(host, 'session', stop.id), /synthetic write failure/)
  assert.deepEqual(support.hostActivity(host, 'session'), { input: true, transfer: true })
  assert.equal(support.listSessions(operator)[0].state, 'unreached')
  db.exec('DROP TRIGGER reject_host_stop')

  const lostReply = support.receiveStop(host, 'session', stop.id)
  assert.deepEqual(support.hostActivity(host, 'session'), { input: false, transfer: false })
  assert.equal(support.listSessions(operator)[0].state, 'unreached')
  support = restart()
  assert.deepEqual(support.hostActivity(host, 'session'), { input: false, transfer: false })
  const reply = support.receiveStop(host, 'session', stop.id)
  assert.deepEqual(reply, lostReply)
  assert.throws(() => support.confirmStop(operator, 'session', { ...reply, receipt: 'forged' }),
    { code: 'unverified-stop' })
  assert.throws(() => support.confirmStop({ ...operator, id: 'other' }, 'session', reply), { code: 'not-found' })
  assert.equal(support.confirmStop(operator, 'session', reply).state, 'terminated')
  assert.equal(support.markUnreached(operator, 'session', stop.id).state, 'terminated')
  assert.equal(restart().listSessions(operator)[0].state, 'terminated')
})
