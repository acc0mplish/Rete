import assert from 'node:assert/strict'
import test from 'node:test'
import { createIncidentTracker } from './registry/incident-tracker.mjs'

const iso = ms => new Date(ms).toISOString()
const scope = { organization: 'org', site: 'north' }
const device = { ...scope, deviceId: 'a' }

test('readmission preserves cause ordering only for the same enrollment', () => {
  const tracker = createIncidentTracker()
  const configure = deviceIds => tracker.configureScope({ ...scope, deviceIds })
  const report = (sequence, ms, healthy, generation = 1) =>
    tracker.recordReport({ ...device, generation, sequence, healthy, at: iso(ms) })
  const cause = (ms, recovered, generation = 1) =>
    tracker.recordCause({ ...device, generation, recovered, at: iso(ms) })
  configure(['a'])
  report(1, 0, false)
  cause(10000, false)
  configure([])
  configure(['a', 'b'])
  assert.equal(tracker.read({ ...device, at: iso(10000) }).cause, null)
  assert.equal(report(2, 5000, false).accepted, true)
  assert.throws(() => cause(9000, true), { status: 400 })
  assert.throws(() => cause(10000, true), { status: 400 })
  report(3, 11000, true)
  report(4, 12000, true)
  const view = tracker.read({ ...device, at: iso(12000) })
  assert.deepEqual([view.state, view.resolved, view.healthyStreak], ['cause-open', false, 0])

  for (const target of [{ ...device, deviceId: 'b' }, { ...device, site: 'south' },
    { ...device, organization: 'other' }]) {
    tracker.configureScope({ ...target, deviceIds: ['a', 'b'] })
    tracker.recordReport({ ...target, generation: 1, sequence: 1, healthy: false, at: iso(0) })
    tracker.recordCause({ ...target, generation: 1, recovered: true, at: iso(9000) })
  }
  cause(20000, false)
  configure([])
  configure(['a'])
  assert.equal(report(1, 13000, false, 2).turnover, true)
  assert.equal(cause(14000, true, 2).generation, 2)
})

function fixture() {
  const tracker = createIncidentTracker()
  tracker.configureScope({ ...scope, deviceIds: ['a'] })
  const report = (generation, sequence, ms, now = ms) =>
    tracker.recordReport({ ...device, generation, sequence, healthy: true, at: iso(ms) }, iso(now))
  const recover = (generation, ms) =>
    tracker.recordCause({ ...device, generation, recovered: true, at: iso(ms) })
  const read = ms => tracker.read({ ...device, at: iso(ms) })
  report(1, 1, 1000)
  tracker.setCollection({ ...scope, status: 'outage', at: iso(2000) })
  tracker.setCollection({ ...scope, status: 'available', at: iso(4000) })
  return { tracker, report, recover, read }
}

test('delayed replacement cannot erase the collection recovery floor or consume its sequence', () => {
  const { report, recover, read } = fixture()
  const before = read(7000)
  assert.deepEqual(report(2, 1, 3000, 7000), { accepted: false, reason: 'stale-report' })
  assert.deepEqual(read(7000), before)
  assert.throws(() => recover(1, 3999), { status: 400 })
  assert.deepEqual(report(2, 1, 7001), { accepted: true, turnover: true })
  assert.throws(() => recover(2, 3999), { status: 400 })
  assert.throws(() => recover(1, 7002), { status: 400 })
  report(2, 2, 7003)
  assert.equal(read(7003).state, 'cause-open')
  assert.equal(read(7003).healthyStreak, 0)
  recover(2, 7004)
  report(2, 3, 7005)
  assert.equal(read(7005).state, 'confirming')
  assert.equal(read(7005).healthyStreak, 1)
  report(2, 4, 7006)
  assert.equal(read(7006).state, 'resolved')
})

test('site floor survives re-registration and ignores repeated availability', () => {
  const { tracker, report, read, recover } = fixture()
  tracker.configureScope({ ...scope, deviceIds: [] })
  tracker.configureScope({ ...scope, deviceIds: ['a'] })
  tracker.setCollection({ ...scope, status: 'available', at: iso(6000) })
  assert.equal(report(2, 1, 3999, 7000).accepted, false)
  assert.equal(report(2, 1, 4000, 7000).accepted, true)
  assert.equal(read(7000).state, 'cause-open')
  recover(2, 4000)
  report(2, 2, 7001)
  assert.equal(report(3, 1, 7002).turnover, true)
  assert.equal(read(7002).cause, null)
  assert.equal(read(7002).healthyStreak, 0)
  assert.equal(read(7002).state, 'cause-open')
})
