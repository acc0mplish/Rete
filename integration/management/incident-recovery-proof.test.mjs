import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { fixture, incident, scope } from './incident-workflow-fixture.mjs'
import { createIncidentWorkflow } from './registry/incident-workflow.mjs'
import { createIncidentTracker, freshReportMs } from './registry/incident-tracker.mjs'

function editDatabase(path, edit) {
  const db = new DatabaseSync(path)
  try {
    edit(db)
  } finally {
    db.close()
  }
}

test('confirmed recovery survives restart, preserves attempts and respects current scope', async t => {
  let available = true
  const f = fixture(t, { readRecovery(query) {
    assert.equal(available, true)
    return { ...query, recovered: true, rawError: 'private' }
  } })
  const { workflow } = f
  workflow.open('north', incident('shared'))
  workflow.open('other', incident('shared', { organization: 'org-b' }))
  await workflow.tick('north')
  f.at(2000)
  const resolved = workflow.resolveIncident('north', 'shared')
  assert.deepEqual(resolved, {
    id: 'shared', source: 'api', state: 'resolved', assignee: null, openedAt: 1000,
    attempts: [{ route: 'primary', attempt: 1, at: 1000, status: 'delivered' }],
  })
  workflow.close()
  available = false
  f.at(999999)
  const restarted = f.start()
  assert.deepEqual(restarted.read('north', 'shared'), {
    ...resolved, recovery: { kind: 'confirmed', checkedAt: 2000 },
  })
  assert.deepEqual(restarted.resolveIncident('north', 'shared'), resolved)
  assert.equal(restarted.read('other', 'shared').recovery, undefined)
  f.grants.delete('north')
  for (const ref of ['north', 'south', 'viewer']) {
    assert.throws(() => restarted.read(ref, 'shared'), { message: 'incident-forbidden' })
  }
})

test('device outcome requires matching tracker evidence fresh at final authorization', t => {
  const tracker = createIncidentTracker()
  const device = { ...scope, deviceId: 'a', generation: 1 }
  const iso = at => new Date(at).toISOString()
  const f = fixture(t, { readRecovery: query => tracker.read({ ...query, at: iso(query.at) }) })
  tracker.configureScope({ ...scope, deviceIds: ['a', 'b'] })
  f.workflow.open('north', incident('first', { source: 'device', deviceId: 'a' }))
  f.workflow.open('north', incident('second', { source: 'device', deviceId: 'b' }))
  tracker.recordReport({ ...device, sequence: 1, healthy: false, at: iso(1000) })
  tracker.recordCause({ ...device, recovered: true, at: iso(1001) })
  for (const sequence of [2, 3]) {
    tracker.recordReport({ ...device, sequence, healthy: true, at: iso(1000 + sequence) })
  }
  f.at(1003)
  const lookup = f.grants.get.bind(f.grants)
  let calls = 0
  f.grants.get = ref => {
    if (++calls === 2) f.at(1004 + freshReportMs)
    return lookup(ref)
  }
  const resolve = id => f.workflow.resolveIncident('north', id)
  assert.throws(() => resolve('first'), { message: 'incident-unrecovered' })
  assert.equal(f.workflow.read('north', 'first').recovery, undefined)
  f.grants.get = lookup
  f.at(1004)
  assert.throws(() => resolve('second'), { message: 'incident-unrecovered' })
  resolve('first')
  f.workflow.close()
  const restarted = f.start()
  assert.deepEqual(restarted.read('north', 'first').recovery, { kind: 'device-streak', checkedAt: 1004 })
  assert.equal(restarted.read('north', 'second').state, 'open')
  assert.equal(restarted.read('north', 'second').recovery, undefined)
})

test('monitor outcome uses the current streak and stays with the resolved incident across restart', async t => {
  const f = fixture(t)
  f.workflow.close()
  let at = 1000
  let health = 'down'
  let continuity = 'first'
  const start = () => createIncidentWorkflow({
    path: f.path,
    clock: () => at,
    resolve: ref => f.grants.get(ref),
    readRecovery: query => ({ ...query, recovered: true }),
    deliver: () => true,
    monitor: {
      scope,
      isCurrent: observation => observation.continuity === continuity,
      observe: time => ({
        at: time, generation: 0, continuity, available: true,
        observed: { api: health, database: 'healthy', worker: 'unknown', collector: 'unknown', relay: 'unknown' },
        heartbeatAt: {},
      }),
    },
  })
  let workflow = start()
  t.after(() => workflow.close())
  const { api: { id } } = await workflow.sample('north')
  health = 'healthy'
  const denied = { message: 'incident-unrecovered' }
  const resolve = () => workflow.resolveIncident('north', id)
  at++
  await workflow.sample('north')
  assert.throws(resolve, denied)
  at++
  await workflow.sample('north')
  workflow.close()
  continuity = 'second'
  workflow = start()
  assert.throws(resolve, denied)
  at++
  await workflow.sample('north')
  assert.throws(resolve, denied)
  at++
  await workflow.sample('north')
  resolve()
  workflow.close()
  continuity = 'third'
  workflow = start()
  const outcome = { kind: 'monitor-streak', checkedAt: at }
  health = 'down'
  at++
  const { api: { id: recurrence } } = await workflow.sample('north')
  assert.notEqual(recurrence, id)
  assert.equal(workflow.read('north', recurrence).recovery, undefined)
  assert.deepEqual(workflow.read('north', id).recovery, outcome)
})

test('legacy and malformed recovery rows omit the field; failed writes roll back resolution', t => {
  const f = fixture(t, { readRecovery: query => ({ ...query, recovered: true }) })
  for (const id of ['legacy', 'bad', 'write']) f.workflow.open('north', incident(id))
  editDatabase(f.path, db => db.exec(`
    UPDATE workflow_incidents SET state = 'resolved' WHERE id IN ('legacy', 'bad');
    DROP TABLE workflow_recovery;
  `))
  f.workflow.close()
  const workflow = f.start()
  assert.equal(workflow.read('north', 'legacy').state, 'resolved')
  workflow.resolveIncident('north', 'legacy')
  assert.equal(Object.hasOwn(workflow.read('north', 'legacy'), 'recovery'), false)

  for (const [kind, time] of [
    ['bad-kind', '1000'], ['device-streak', '1000'], ['confirmed', '999'],
    ['confirmed', '1000.5'], ['confirmed', '9223372036854775807'],
  ]) {
    editDatabase(f.path, db => {
      db.exec('PRAGMA ignore_check_constraints = ON; DELETE FROM workflow_recovery')
      const put = db.prepare(`INSERT INTO workflow_recovery VALUES ('org-a', 'bad', ?, ${time})`)
      if (time === '1000.5') assert.throws(() => put.run(kind))
      else put.run(kind)
    })
    assert.equal(Object.hasOwn(workflow.read('north', 'bad'), 'recovery'), false)
  }
  editDatabase(f.path, db => db.exec(`
    CREATE TRIGGER fail_recovery BEFORE INSERT ON workflow_recovery
    BEGIN SELECT RAISE(ABORT, 'private'); END;
  `))
  const resolve = () => workflow.resolveIncident('north', 'write')
  assert.throws(resolve, { message: 'incident-unavailable' })
  assert.equal(workflow.read('north', 'write').state, 'open')
  assert.equal(workflow.read('north', 'write').recovery, undefined)
  editDatabase(f.path, db => db.exec('DROP TRIGGER fail_recovery'))
  resolve()
  assert.deepEqual(workflow.read('north', 'write').recovery, { kind: 'confirmed', checkedAt: 1000 })
})

test('revocation at the final grant check leaves state and recovery uncommitted', t => {
  const f = fixture(t, { readRecovery(query) {
    f.grants.delete('north')
    return { ...query, recovered: true }
  } })
  f.workflow.open('north', incident('revoked'))
  assert.throws(() => f.workflow.resolveIncident('north', 'revoked'), { message: 'incident-forbidden' })
  f.workflow.close()
  const row = f.start().read('admin', 'revoked')
  assert.equal(row.state, 'open')
  assert.equal(Object.hasOwn(row, 'recovery'), false)
  editDatabase(f.path, db => {
    assert.equal(db.prepare('SELECT COUNT(*) AS total FROM workflow_recovery').get().total, 0)
    db.exec("INSERT INTO workflow_recovery VALUES ('org-a', 'revoked', 'confirmed', 1000)")
  })
  assert.equal(Object.hasOwn(f.start().read('admin', 'revoked'), 'recovery'), false)
})
