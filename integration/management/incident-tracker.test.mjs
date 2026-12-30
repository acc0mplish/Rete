import assert from 'node:assert/strict'
import test from 'node:test'
import {
  createIncidentTracker, freshReportMs, requiredHealthyReports,
} from './registry/incident-tracker.mjs'

const epoch = Date.parse('2026-05-01T12:00:00.000Z')
const iso = offset => new Date(epoch + offset).toISOString()
const organization = 'org-a'
const site = 'site-1'
const invalid = { status: 400 }
const report = (deviceId, sequence, healthy, offset, generation = 1) => ({
  organization, site, deviceId, generation, sequence, healthy, at: iso(offset),
})
const cause = (deviceId, recovered, offset, generation = 1) => ({
  organization, site, deviceId, generation, recovered, at: iso(offset),
})
const manual = (deviceId, offset) => ({ organization, site, deviceId, by: 'operator', at: iso(offset) })
const trackerWith = ids => {
  const tracker = createIncidentTracker()
  tracker.configureScope({ organization, site, deviceIds: ids })
  return tracker
}
const read = (tracker, deviceId, offset) => tracker.read({ organization, site, deviceId, at: iso(offset) })
const snapshot = (tracker, offset, scope = { organization, site }) =>
  tracker.snapshot({ ...scope, at: iso(offset) })

test('20 synthetic devices: 19 recover and the last remains without fresh evidence', () => {
  const devices = Array.from({ length: 20 }, (_, index) => `device-${index + 1}`)
  const tracker = trackerWith(devices)
  for (const deviceId of devices) tracker.recordReport(report(deviceId, 1, false, 0))
  assert.equal(snapshot(tracker, 0).every(item => item.state === 'cause-open' && !item.resolved), true)

  for (const deviceId of devices.slice(0, 19)) {
    tracker.recordCause(cause(deviceId, true, 1_000))
    tracker.recordReport(report(deviceId, 2, true, 2_000))
    assert.equal(read(tracker, deviceId, 2_000).healthyStreak, 1)
    tracker.recordReport(report(deviceId, 3, true, 3_000))
  }
  const last = devices[19]
  tracker.recordCause(cause(last, true, 1_000))
  tracker.recordReport(report(last, 2, true, 2_000))

  let views = snapshot(tracker, 3_000)
  assert.equal(views.filter(item => item.resolved).length, 19)
  assert.equal(views.filter(item => !item.resolved).length, 1)
  const remaining = read(tracker, last, 3_000)
  assert.deepEqual(
    [remaining.state, remaining.healthyStreak, remaining.resolved],
    ['confirming', 1, false],
  )

  const later = 3_000 + freshReportMs + 1
  views = snapshot(tracker, later)
  assert.equal(views.every(item => item.state === 'stale-report' && !item.resolved), true)
  const stale = read(tracker, last, later)
  assert.deepEqual([stale.state, stale.resolved], ['stale-report', false])
  assert.equal(requiredHealthyReports, 2)
})

test('collection outage, stale report, manual confirmation and cause recovery stay distinct', () => {
  const tracker = trackerWith(['d1'])
  tracker.recordReport(report('d1', 1, false, 0))
  tracker.confirmManually(manual('d1', 1_000))
  let view = read(tracker, 'd1', 1_000)
  assert.equal(view.state, 'cause-open')
  assert.equal(view.manualConfirmation.source, 'manual')
  assert.equal(view.cause, null)

  tracker.recordReport(report('d1', 2, true, 2_000))
  tracker.recordReport(report('d1', 3, true, 3_000))
  view = read(tracker, 'd1', 3_000)
  assert.deepEqual([view.state, view.healthyStreak, view.resolved], ['cause-open', 0, false])

  tracker.recordCause(cause('d1', true, 4_000))
  view = read(tracker, 'd1', 4_000)
  assert.deepEqual([view.state, view.healthyStreak, view.cause.source], ['confirming', 0, 'indicator'])
  tracker.setCollection({ organization, site, status: 'outage', at: iso(5_000) })
  tracker.recordReport(report('d1', 4, true, 5_000))
  tracker.recordReport(report('d1', 5, true, 6_000))
  view = read(tracker, 'd1', 6_000)
  assert.deepEqual(
    [view.state, view.collection, view.healthyStreak, view.resolved],
    ['collection-outage', 'outage', 0, false],
  )
  tracker.setCollection({ organization, site, status: 'available', at: iso(7_000) })
  view = read(tracker, 'd1', 7_000)
  assert.deepEqual([view.state, view.resolved, view.healthyStreak], ['cause-open', false, 0])

  const staleTracker = trackerWith(['d2'])
  staleTracker.recordReport(report('d2', 1, false, 0))
  view = read(staleTracker, 'd2', freshReportMs + 1)
  assert.equal(view.state, 'stale-report')
  assert.equal(view.resolved, false)
  staleTracker.setCollection({ organization, site, status: 'outage', at: iso(freshReportMs + 2) })
  assert.equal(read(staleTracker, 'd2', freshReportMs + 2).state, 'collection-outage')
})

test('duplicates, out-of-order, stale and invalid reports do not advance evidence', () => {
  const tracker = trackerWith(['d1'])
  tracker.recordReport(report('d1', 1, false, 0))
  tracker.recordReport(report('d1', 2, true, 1_000))
  assert.deepEqual(tracker.recordReport(report('d1', 2, true, 2_000)), { accepted: false, reason: 'duplicate' })
  assert.deepEqual(tracker.recordReport(report('d1', 1, true, 3_000)), { accepted: false, reason: 'out-of-order' })
  assert.deepEqual(
    tracker.recordReport(report('d1', 3, true, 500), iso(2_000)),
    { accepted: false, reason: 'stale-report' },
  )
  assert.deepEqual(
    tracker.recordReport(report('d1', 3, true, 2_000), iso(freshReportMs + 2_001)),
    { accepted: false, reason: 'stale-report' },
  )
  const view = read(tracker, 'd1', 1_000)
  assert.deepEqual(
    [view.latest.generation, view.latest.sequence, view.latest.at],
    [1, 2, iso(1_000)],
  )
  assert.equal(read(tracker, 'd1', 1_000 + freshReportMs + 1).state, 'stale-report')

  assert.throws(() => tracker.recordReport(report('d1', 0, true, 1_000)), invalid)
  assert.throws(() => tracker.recordReport(report('d1', 3, 'yes', 1_000)), invalid)
  assert.throws(() => tracker.recordReport({ ...report('d1', 3, true, 1_000), at: 'bad' }), invalid)
  assert.throws(() => tracker.recordReport({ ...report('d1', 3, true, 1_000), generation: 0 }), invalid)
  assert.throws(
    () => tracker.recordReport(report('d1', 3, true, 2_000), iso(1_000)),
    invalid,
  )
})

test('registration generation turnover resets evidence and ignores the old generation', () => {
  const tracker = trackerWith(['d1'])
  tracker.recordReport(report('d1', 1, false, 0))
  tracker.recordCause(cause('d1', true, 1_000))
  tracker.recordReport(report('d1', 2, true, 2_000))
  assert.equal(read(tracker, 'd1', 2_000).healthyStreak, 1)

  assert.deepEqual(
    tracker.recordReport(report('d1', 1, true, 3_000, 2)),
    { accepted: true, turnover: true },
  )
  let view = read(tracker, 'd1', 3_000)
  assert.deepEqual(
    [view.latest.generation, view.latest.sequence, view.state, view.healthyStreak, view.cause],
    [2, 1, 'healthy', 0, null],
  )
  const before = JSON.stringify(view)
  assert.deepEqual(
    tracker.recordReport(report('d1', 3, true, 4_000, 1)),
    { accepted: false, reason: 'old-generation' },
  )
  assert.equal(JSON.stringify(read(tracker, 'd1', 4_000)), before)

  tracker.recordReport(report('d1', 2, false, 5_000, 2))
  tracker.recordCause(cause('d1', true, 6_000, 2))
  tracker.recordReport(report('d1', 3, true, 7_000, 2))
  tracker.recordReport(report('d1', 5, true, 8_000, 2))
  assert.equal(read(tracker, 'd1', 8_000).healthyStreak, 1)
  tracker.recordReport(report('d1', 6, true, 9_000, 2))
  view = read(tracker, 'd1', 9_000)
  assert.deepEqual(
    [view.state, view.resolved, view.latest.generation, view.latest.sequence],
    ['resolved', true, 2, 6],
  )
})

test('organization and site isolate evidence; scope reduction hides without resolving', () => {
  const tracker = createIncidentTracker()
  const north = { organization: 'org-a', site: 'north' }
  const south = { organization: 'org-a', site: 'south' }
  const otherOrg = { organization: 'org-b', site: 'north' }
  tracker.configureScope({ ...north, deviceIds: ['d1', 'd2'] })
  tracker.configureScope({ ...south, deviceIds: ['d1'] })
  tracker.configureScope({ ...otherOrg, deviceIds: ['d1'] })
  for (const scope of [north, south, otherOrg]) {
    tracker.recordReport({ ...report('d1', 1, false, 0), ...scope })
  }
  tracker.recordReport({ ...report('d2', 1, false, 0), ...north })
  tracker.recordReport({ ...report('d1', 2, true, 1_000), ...north })

  const scopeSnapshot = (scope, offset = 1_000) => snapshot(tracker, offset, scope)
  assert.deepEqual(scopeSnapshot(north).map(item => item.deviceId), ['d1', 'd2'])
  assert.deepEqual(scopeSnapshot(south).map(item => item.deviceId), ['d1'])
  assert.equal(scopeSnapshot(south)[0].latest.sequence, 1)
  assert.equal(scopeSnapshot(otherOrg)[0].latest.sequence, 1)
  assert.equal(scopeSnapshot(north)[0].latest.sequence, 2)

  tracker.configureScope({ ...north, deviceIds: ['d1'] })
  assert.deepEqual(scopeSnapshot(north).map(item => item.deviceId), ['d1'])
  assert.deepEqual(
    tracker.recordReport({ ...report('d2', 2, false, 1_000), ...north }),
    { accepted: false, reason: 'out-of-scope' },
  )
  assert.throws(() => tracker.read({ ...north, deviceId: 'd2', at: iso(1_000) }), invalid)

  tracker.configureScope({ ...north, deviceIds: ['d1', 'd2'] })
  const readded = tracker.read({ ...north, deviceId: 'd2', at: iso(1_000) })
  assert.deepEqual([readded.state, readded.latest, readded.resolved], ['no-report', null, false])
})

test('rejoining a scope retains only generation, sequence and timestamp floors', () => {
  const tracker = trackerWith(['desk'])
  tracker.recordReport(report('desk', 4, false, 0, 2))
  tracker.recordCause(cause('desk', true, 1, 2))
  tracker.recordReport(report('desk', 5, true, 2, 2))
  tracker.confirmManually(manual('desk', 3))
  tracker.configureScope({ organization, site, deviceIds: [] })
  tracker.configureScope({ organization, site, deviceIds: ['desk'] })
  for (const [generation, sequence, reason] of [
    [1, 10, 'old-generation'], [2, 5, 'duplicate'], [2, 4, 'out-of-order'],
  ]) {
    assert.deepEqual(tracker.recordReport(report('desk', sequence, true, 4, generation)),
      { accepted: false, reason })
  }
  for (const at of [1, 2]) {
    assert.deepEqual(tracker.recordReport(report('desk', 6, true, at, 2), iso(4)),
      { accepted: false, reason: 'stale-report' })
  }
  assert.deepEqual(read(tracker, 'desk', 4), read(trackerWith(['desk']), 'desk', 4))
  assert.deepEqual(tracker.recordReport(report('desk', 6, true, 5, 2)), { accepted: true, turnover: false })
  assert.deepEqual(tracker.recordReport(report('desk', 1, true, 6, 3)), { accepted: true, turnover: true })
})

test('a gap after recovery needs a new consecutive pair', () => {
  const tracker = trackerWith(['desk'])
  tracker.recordReport(report('desk', 1, false, 0))
  tracker.recordCause(cause('desk', true, 1))
  for (const sequence of [2, 3, 5, 6]) {
    tracker.recordReport(report('desk', sequence, true, sequence))
    const view = read(tracker, 'desk', sequence)
    const resolved = sequence === 3 || sequence === 6
    assert.deepEqual([view.state, view.resolved, view.healthyStreak],
      [resolved ? 'resolved' : 'confirming', resolved, resolved ? 2 : 1])
  }
})
