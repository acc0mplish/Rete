import assert from 'node:assert/strict'
import test from 'node:test'
import { createIncidentTracker, freshReportMs } from './registry/incident-tracker.mjs'

const iso = ms => new Date(ms).toISOString()
const device = { organization: 'org', site: 'north', deviceId: 'a' }
const invalid = { status: 400 }

function fixture() {
  const tracker = createIncidentTracker()
  for (const site of ['north', 'south']) {
    tracker.configureScope({ organization: 'org', site, deviceIds: ['a', 'b'] })
  }
  const read = (ms, target = device) => tracker.read({ ...target, at: iso(ms) })
  const report = (sequence, ms, healthy = true, generation = 1, target = device) =>
    tracker.recordReport({ ...target, sequence, generation, healthy, at: iso(ms) })
  const recover = (ms, generation = 1, target = device) =>
    tracker.recordCause({ ...target, generation, recovered: true, at: iso(ms) })
  const collection = (status, ms) => tracker.setCollection({ ...device, status, at: iso(ms) })
  const resolve = (target = device) => {
    report(1, 0, false, 1, target)
    recover(1000, 1, target)
    report(2, 2000, true, 1, target)
    report(3, 3000, true, 1, target)
    assert.equal(read(3000, target).resolved, true)
  }
  return { tracker, read, report, recover, collection, resolve }
}

test('first stale gap opens an incident without an intervening read', () => {
  const { report, read, recover } = fixture()
  report(1, 1)
  const stale = 1 + freshReportMs + 1
  assert.equal(read(stale - 1).state, 'healthy')
  report(2, stale)
  const view = read(stale)
  assert.deepEqual([view.state, view.resolved, view.healthyStreak], ['cause-open', false, 0])
  assert.throws(() => recover(stale - 1), invalid)
  assert.throws(() => recover(stale + 1, 2), invalid)
  recover(stale + 1)
  report(3, stale + 2)
  assert.equal(read(stale + 2).state, 'confirming')
  report(4, stale + 3)
  assert.equal(read(stale + 3).state, 'resolved')
})

test('first expiry can be observed by the recovery indicator itself', () => {
  const { report, recover, read } = fixture()
  report(1, 0)
  assert.throws(() => recover(freshReportMs), invalid)
  recover(freshReportMs + 1)
  assert.equal(read(freshReportMs + 1).state, 'stale-report')
  report(2, freshReportMs + 2)
  assert.equal(read(freshReportMs + 2).state, 'confirming')
  report(3, freshReportMs + 3)
  assert.equal(read(freshReportMs + 3).resolved, true)
})

test('first collection outage invalidates earlier normal evidence without a device fault', () => {
  const { report, collection, read, recover } = fixture()
  report(1, 1)
  assert.equal(read(1).state, 'healthy')
  collection('outage', 2)
  assert.equal(read(2).state, 'collection-outage')
  collection('available', 3)
  const view = read(3)
  assert.deepEqual([view.state, view.latest.healthy, view.cause, view.resolved],
    ['cause-open', true, null, false])
  assert.throws(() => recover(2), invalid)
  assert.throws(() => recover(4, 2), invalid)
  recover(4)
  report(2, 5)
  assert.equal(read(5).state, 'confirming')
  report(3, 6)
  assert.equal(read(6).state, 'resolved')
})

test('collection ordering rejects older events and same-time conflicts in both directions', () => {
  const { collection, read, resolve } = fixture()
  resolve()
  const outage = collection('outage', 5000)
  assert.deepEqual(collection('outage', 5000), outage)
  assert.throws(() => collection('available', 4000), invalid)
  assert.throws(() => collection('available', 5000), invalid)
  assert.equal(read(5000).state, 'collection-outage')
  assert.equal(read(5000).resolved, false)
  collection('available', 6000)
  assert.throws(() => collection('outage', 5500), invalid)
  assert.throws(() => collection('outage', 6000), invalid)
  assert.equal(read(6000).collection, 'available')
})

test('collection recovery requires a new indicator and two reports after restoration', () => {
  const { collection, read, resolve, report, recover } = fixture()
  const south = { ...device, site: 'south' }
  resolve()
  resolve(south)
  collection('outage', 5000)
  assert.equal(read(5000, south).resolved, true)
  assert.throws(() => recover(5100), invalid)
  report(4, 5200)
  report(5, 5300)
  collection('available', 6000)
  assert.throws(() => recover(5900), invalid)
  report(6, 6100)
  report(7, 6200)
  assert.equal(read(6200).state, 'cause-open')
  recover(6300)
  report(8, 6400)
  assert.equal(read(6400).resolved, false)
  report(9, 6500)
  assert.equal(read(6500).resolved, true)
})

test('same-generation recurrence rejects previous recovery and missing generation', () => {
  const { tracker, resolve, report, read, recover } = fixture()
  const sibling = { ...device, deviceId: 'b' }
  resolve()
  resolve(sibling)
  report(4, 5000, false)
  assert.throws(() => recover(1000), invalid)
  assert.throws(() => tracker.recordCause({ ...device, recovered: true, at: iso(5100) }), invalid)
  report(5, 5200)
  report(6, 5300)
  assert.equal(read(5300).state, 'cause-open')
  assert.equal(read(5300, sibling).resolved, true)
  recover(5400)
  report(7, 5500)
  assert.equal(read(5500).resolved, false)
  report(8, 5600)
  assert.equal(read(5600).resolved, true)
})

test('delayed failure clears recovery but preserves the generation cause watermark', () => {
  const { tracker, report, recover, read } = fixture()
  report(1, 0, false)
  recover(10000)
  assert.equal(tracker.recordReport({
    ...device, generation: 1, sequence: 2, healthy: false, at: iso(5000),
  }, iso(11000)).accepted, true)
  assert.throws(() => recover(9000), invalid)
  assert.throws(() => recover(10000), invalid)
  report(3, 11001)
  report(4, 11002)
  assert.equal(read(11002).state, 'cause-open')
  recover(11003)
  report(5, 11004)
  assert.equal(read(11004).healthyStreak, 1)
  report(6, 11005)
  assert.equal(read(11005).resolved, true)
  recover(20000)
  assert.equal(report(1, 12000, false, 2).turnover, true)
  assert.equal(recover(12001, 2).generation, 2)
})

test('new registration rejects delayed recovery even with a newer timestamp', () => {
  const { resolve, report, read, recover } = fixture()
  resolve()
  report(1, 5000, false, 2)
  assert.throws(() => recover(6000, 1), invalid)
  report(2, 7000, true, 2)
  report(3, 8000, true, 2)
  assert.equal(read(8000).cause, null)
  assert.equal(read(8000).resolved, false)
  recover(9000, 2)
  report(4, 10000, true, 2)
  report(5, 11000, true, 2)
  assert.equal(read(11000).resolved, true)
})

test('expiry clears resolution at the first millisecond beyond freshness', () => {
  const { resolve, read, recover, report } = fixture()
  resolve()
  const stale = 3000 + freshReportMs + 1
  assert.equal(read(stale - 1).resolved, true)
  const view = read(stale)
  assert.deepEqual([view.state, view.resolved, view.cause, view.healthyStreak],
    ['stale-report', false, null, 0])
  assert.throws(() => recover(stale - 1), invalid)
  recover(stale + 1)
  report(4, stale + 2)
  assert.equal(read(stale + 2).healthyStreak, 1)
  assert.equal(read(stale + 2).resolved, false)
  report(5, stale + 3)
  assert.equal(read(stale + 3).resolved, true)
})

test('a stale gap reopens the incident even without an intervening read', () => {
  const { resolve, read, report } = fixture()
  resolve()
  report(4, freshReportMs + 4000)
  report(5, freshReportMs + 5000)
  const view = read(freshReportMs + 5000)
  assert.deepEqual([view.state, view.resolved, view.healthyStreak], ['cause-open', false, 0])
})
