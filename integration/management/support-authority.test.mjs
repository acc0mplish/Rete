import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { createSyntheticSupport } from './registry/support-session.mjs'

test('grant operations require own entries and actions require an explicit operation', t => {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  const identity = { organizationId: 'org', generation: 1 }
  const operator = { ...identity, kind: 'operator', id: 'op', siteIds: new Set(['west']) }
  const session = {
    id: 'session', siteId: 'west', transport: 'direct', hostId: 'host', operatorId: 'op', userId: 'user',
  }
  const create = operations => createSyntheticSupport({
    db, ...identity, now: () => 1000,
    sessions: [{ ...session, grant: { id: 'grant', expiresAt: 90_000, operations } }],
  })
  const inherited = Object.setPrototypeOf(new Array(1), ['assist'])
  const sparse = ['assist']
  sparse[2] = 'observe'
  for (const operations of [new Array(1), sparse, inherited]) {
    assert.throws(() => create(operations), { code: 'invalid-session' })
  }
  const support = create(['assist'])
  const action = { userId: 'user', hostId: 'host', parameters: {} }
  for (const input of [action, Object.assign(Object.create({ operation: 'assist' }), action)]) {
    assert.throws(() => support.requestConsent(operator, 'session', input), { code: 'action-out-of-scope' })
  }
})

test('direct and relay reads respect site scope, organization and generation', t => {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  const organizationId = 'org-a'
  const grant = { id: 'grant', expiresAt: 90_000, operations: ['assist'] }
  const common = { hostId: 'host', operatorId: 'assigned', userId: 'user', grant }
  const sessions = [
    { ...common, id: 'direct', siteId: 'west', transport: 'direct' },
    { ...common, id: 'relay', siteId: 'west', transport: 'relay' },
    { ...common, id: 'other', siteId: 'east', transport: 'relay' },
  ]
  const support = generation => createSyntheticSupport({ db, organizationId, generation, sessions, now: () => 0 })
  const actor = { kind: 'operator', id: 'assigned', organizationId, generation: 1, siteIds: new Set(['west']) }
  const first = support(1)
  assert.deepEqual(first.listSessions(actor), [
    { id: 'direct', siteId: 'west', transport: 'direct', state: 'active' },
    { id: 'relay', siteId: 'west', transport: 'relay', state: 'active' },
  ])
  assert.deepEqual(first.listSessions(actor, { siteId: 'east' }), [])
  assert.deepEqual(first.listSessions(actor, { transport: 'relay' }).map(item => item.id), ['relay'])
  assert.throws(() => first.listSessions(actor, { transport: 'unknown' }), { code: 'invalid-query' })
  assert.throws(() => first.listSessions({ ...actor, organizationId: 'org-b' }), { code: 'not-found' })
  assert.throws(() => first.requestStop({ ...actor, id: 'unassigned' }, 'direct'), { code: 'not-found' })
  assert.throws(() => first.requestStop(actor, 'other'), { code: 'not-found' })

  const action = { userId: 'user', hostId: 'host', operation: 'assist', parameters: {} }
  const request = first.requestConsent(actor, 'direct', action)
  const second = support(2)
  const currentActor = { ...actor, generation: 2 }
  assert.throws(() => first.consumeConsent(actor, 'direct', request.id, action), { code: 'stale-organization' })
  assert.throws(() => second.consumeConsent(currentActor, 'direct', request.id, action), { code: 'not-found' })
  assert.throws(() => second.listSessions(actor), { code: 'not-found' })
  assert.throws(() => support(1), { code: 'stale-organization' })
  assert.throws(() => createSyntheticSupport({ db, organizationId: 'org-b', generation: 3, sessions }),
    { code: 'stale-organization' })
  assert.equal(second.listSessions(currentActor).length, 2)
})

test('ignored authority writes and rewritten stop state roll back', t => {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  const identity = { organizationId: 'org', generation: 1 }
  const operator = { ...identity, kind: 'operator', id: 'op', siteIds: new Set(['west']) }
  const session = {
    id: 'session', siteId: 'west', transport: 'direct', hostId: 'host', operatorId: 'op', userId: 'user',
    grant: { id: 'grant', expiresAt: 90_000, operations: ['assist'] },
  }
  const create = sessions => createSyntheticSupport({ db, ...identity, sessions })
  create([])
  for (const event of ['UPDATE ON support_organization', 'INSERT ON support_session']) {
    db.exec(`CREATE TEMP TRIGGER fault BEFORE ${event} BEGIN SELECT RAISE(IGNORE); END`)
    assert.throws(() => create([session]), { code: 'evidence-unavailable' })
    db.exec('DROP TRIGGER fault')
  }
  const api = create([session])
  db.exec(`CREATE TEMP TRIGGER fault AFTER UPDATE ON support_session WHEN json_extract(NEW.state, '$.stop') IS NOT NULL
    BEGIN UPDATE support_session SET state = OLD.state; END`)
  assert.throws(() => api.requestStop(operator, session.id), { code: 'evidence-unavailable' })
  assert.equal(api.canReconnect(operator, session.id), true)
})
