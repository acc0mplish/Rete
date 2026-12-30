import assert from 'node:assert/strict'
import test from 'node:test'
import { createIncidentTracker, freshReportMs } from './registry/incident-tracker.mjs'
import { fixture, incident, scope } from './incident-workflow-fixture.mjs'

test('requires current admin organization and site for every operation', async t => {
  const { workflow, grants, events } = fixture(t)
  const denied = { message: 'incident-forbidden' }
  for (const ref of ['missing', 'viewer', 'south', 'other']) {
    assert.throws(() => workflow.open(ref, incident('issue')), denied)
  }
  assert.deepEqual(workflow.open('north', incident('issue')), {
    id: 'issue', source: 'api', state: 'open', assignee: null, openedAt: 1000, attempts: [],
  })
  workflow.open('other', incident('issue', { organization: 'org-b', source: 'relay' }))
  assert.equal(workflow.read('other', 'issue').source, 'relay')
  for (const ref of ['missing', 'viewer', 'south']) {
    assert.throws(() => workflow.read(ref, 'issue'), denied)
    assert.throws(() => workflow.acknowledge(ref, 'issue'), denied)
    assert.throws(() => workflow.assign(ref, 'issue', 'north'), denied)
    assert.throws(() => workflow.resolveIncident(ref, 'issue'), denied)
    assert.throws(() => workflow.assign('north', 'issue', ref), denied)
  }
  assert.throws(() => workflow.assign('north', 'issue', 'other'), denied)
  assert.equal(workflow.assign('admin', 'issue', 'north').assignee, 'north')
  assert.throws(() => workflow.open('admin', incident('issue', { site: 'south' })),
    { message: 'incident-conflict' })
  grants.delete('north')
  assert.throws(() => workflow.read('north', 'issue'), denied)
  await assert.rejects(workflow.tick('north'), denied)
  await workflow.tick('south')
  assert.deepEqual(events, [])
})

test('validates incident and device identifiers and source combinations', t => {
  const { workflow } = fixture(t)
  const invalid = { message: 'incident-invalid' }
  for (const id of ['', 'a'.repeat(65), 'x/y', 'x\n', 'x y']) {
    assert.throws(() => workflow.open('admin', incident(id)), invalid)
  }
  for (const overrides of [
    { source: 'unknown' }, { source: 'device' }, { source: 'device', deviceId: '/a' },
    { deviceId: 'a' }, { deviceId: undefined },
  ]) assert.throws(() => workflow.open('admin', incident('issue', overrides)), invalid)
  assert.equal(workflow.open('admin', incident('Z_-' + 'a'.repeat(61))).state, 'open')
})

test('requires positive matching recovery for each non-device source', async t => {
  let proof
  let query
  const { workflow, events } = fixture(t, { readRecovery(input) { query = input; return proof } })
  for (const source of ['api', 'database', 'worker', 'collector', 'relay']) {
    workflow.open('admin', incident(source, { source }))
    for (const value of [
      null, { ...scope, source, recovered: 1 }, { ...scope, source: 'device', recovered: true },
      { ...scope, site: 'south', source, recovered: true },
      { ...scope, organization: 'org-b', source, recovered: true },
    ]) {
      proof = value
      assert.throws(() => workflow.resolveIncident('admin', source), { message: 'incident-unrecovered' })
    }
    assert.deepEqual(query, { ...scope, source, deviceId: null, at: 1000 })
    proof = { ...scope, source, recovered: true }
    assert.equal(workflow.resolveIncident('admin', source).state, 'resolved')
    assert.throws(() => workflow.assign('admin', source, 'north'), { message: 'incident-conflict' })
  }
  await workflow.tick('admin')
  assert.deepEqual(events, [])
})

test('uses real tracker evidence and suppresses dispatch during collection outage', async t => {
  const tracker = createIncidentTracker()
  const iso = at => new Date(at).toISOString()
  const device = { ...scope, deviceId: 'device-a' }
  const report = (sequence, at, healthy) =>
    tracker.recordReport({ ...device, generation: 1, sequence, at: iso(at), healthy })
  const collection = (status, at) => tracker.setCollection({ ...scope, status, at: iso(at) })
  tracker.configureScope({ ...scope, deviceIds: [device.deviceId, 'device-b'] })
  let wrongDevice = false
  const { workflow, at, events } = fixture(t, {
    readRecovery(input) {
      assert.deepEqual(Object.keys(input).sort(), ['at', 'deviceId', 'organization', 'site'])
      return tracker.read({ ...input, deviceId: wrongDevice ? 'device-b' : input.deviceId, at: iso(input.at) })
    },
  })
  const unresolved = () =>
    assert.throws(() => workflow.resolveIncident('admin', 'device-issue'), { message: 'incident-unrecovered' })
  const open = id => workflow.open('admin', incident(id, { source: 'device', deviceId: device.deviceId }))
  report(1, 1000, false)
  open('device-issue')
  open('stale-issue')
  collection('outage', 1001)
  at(1001)
  await workflow.tick('admin')
  assert.deepEqual(events, [])
  unresolved()

  collection('available', 1002)
  tracker.confirmManually({ ...device, by: 'admin', at: iso(1003) })
  at(1003)
  unresolved()
  tracker.recordCause({ ...device, generation: 1, recovered: true, at: iso(1004) })
  report(2, 1005, true)
  at(1005)
  unresolved()
  report(3, 1006, true)
  at(1006)
  wrongDevice = true
  unresolved()
  wrongDevice = false
  assert.equal(workflow.resolveIncident('admin', 'device-issue').state, 'resolved')
  report(5, 1007, true)
  at(1007)
  assert.throws(() => workflow.resolveIncident('admin', 'stale-issue'), { message: 'incident-unrecovered' })
  assert.equal(workflow.read('admin', 'stale-issue').state, 'open')
  report(6, 1008, true)
  at(1009 + freshReportMs)
  assert.throws(() => workflow.resolveIncident('admin', 'stale-issue'), { message: 'incident-unrecovered' })
})

for (const change of [{ organization: 'org-b' }, { actor: 'replacement' }, { login: 'new-login' },
  { sites: ['south'] }]) {
  test(`assignment and resolution reject changed ${Object.keys(change)[0]} during lookup`, t => {
    const { workflow, grants } = fixture(t, {
      readRecovery(query) {
        grants.set('admin', { ...original, ...change })
        return { ...query, recovered: true }
      },
    })
    const original = { ...grants.get('admin'), login: 'initial' }
    grants.set('admin', original)
    workflow.open('admin', incident('shared'))
    workflow.open('other', incident('shared', { organization: 'org-b' }))
    const denied = { message: 'incident-forbidden' }
    assert.throws(() => workflow.resolveIncident('admin', 'shared'), denied)
    grants.set('admin', original)
    grants.set('delegate', {
      ...grants.get('north'),
      get actor() {
        grants.set('admin', { ...original, ...change })
        return 'north'
      },
    })
    assert.throws(() => workflow.assign('admin', 'shared', 'delegate'), denied)
    for (const ref of ['north', 'other']) {
      const row = workflow.read(ref, 'shared')
      assert.equal(row.state, 'open')
      assert.equal(row.assignee, null)
    }
  })
}

test('continuous recovery keeps the first marker and suppresses repeat delivery', async t => {
  const tracker = createIncidentTracker()
  const iso = ms => new Date(ms).toISOString()
  const device = { ...scope, deviceId: 'a', generation: 1 }
  tracker.configureScope({ ...scope, deviceIds: ['a'] })
  const { workflow, at, events } = fixture(t, {
    readRecovery: query => tracker.read({ ...query, at: iso(query.at) }),
  })
  const indicator = (ms, recovered = true) => tracker.recordCause({ ...device, recovered, at: iso(ms) })
  const report = sequence => tracker.recordReport({
    ...device, sequence, healthy: sequence > 1, at: iso(1000 + sequence * 10),
  })
  report(1)
  at(1010)
  workflow.open('admin', incident('repeat', { source: 'device', deviceId: 'a' }))
  const first = indicator(1011)
  report(2)
  assert.deepEqual(indicator(1021), first)
  at(1021)
  assert.throws(() => workflow.resolveIncident('admin', 'repeat'), /incident-unrecovered/)
  report(3)
  assert.deepEqual(indicator(1031), first)
  assert.throws(() => indicator(1030, false), { status: 400 })
  at(1031)
  await workflow.tick('admin')
  assert.deepEqual(events, [])
  assert.equal(workflow.resolveIncident('admin', 'repeat').state, 'resolved')
  indicator(1032, false)
  assert.equal(indicator(1033).at, iso(1033))
  report(4)
  assert.equal(tracker.read({ ...device, at: iso(1040) }).resolved, false)
})
