import assert from 'node:assert/strict'
import test from 'node:test'
import { loadIOSShareRoundtrip } from './tests/ios-share-roundtrip.mjs'

const path = process.env.RETE_IOS_SHARE_FIXTURE
const options = { skip: !path && 'Compile the Swift fixture and set RETE_IOS_SHARE_FIXTURE' }
const commonKeys = [
  'organizationId', 'siteId', 'deviceId', 'generation',
  'observationEpoch', 'sequence', 'platform', 'role'
]

function expectReport(fixture, name, phase, display, delayed = false) {
  const report = fixture.reports[name]
  assert.ok(report, name)
  const keys = phase === undefined ? commonKeys : [...commonKeys, 'shareGeneration', 'phase']
  assert.deepEqual(Object.keys(report).sort(), [...keys].sort(), name)
  assert.equal(report.platform, 'ios', name)
  assert.equal(report.role, phase === undefined ? 'controller' : 'share', name)
  assert.equal(report.phase, phase, name)
  assert.equal(fixture.ingest(report), true, name)
  const state = fixture.read()
  assert.equal(state?.sequence, report.sequence, name)
  assert.equal(state?.display, display, name)
  assert.equal(state?.delayed, delayed, name)
  assert.equal(state?.input, phase === undefined ? 'not-applicable' : 'view-only', name)
  assert.equal(fixture.allowsInput(), false, name)
}

test('Swift reports round-trip through the iOS role, heartbeat, and stop fences', options, () => {
  const fixture = loadIOSShareRoundtrip(path)
  const { current, reports } = fixture
  expectReport(fixture, 'controller', undefined, 'not-applicable')
  current.role = 'share'
  current.observationEpoch = 2
  assert.equal(fixture.ingest(reports.controller), false)
  expectReport(fixture, 'starting', 'starting', 'unknown')
  expectReport(fixture, 'running', 'running', 'active')
  fixture.advance(5_999)
  assert.equal(fixture.read()?.display, 'active')
  assert.equal(fixture.allowsInput(), false)
  fixture.advance(1)
  assert.equal(fixture.read()?.display, 'stale')
  assert.equal(fixture.allowsInput(), false)

  current.observationEpoch = 3
  assert.equal(fixture.read(), null)
  assert.equal(fixture.ingest(reports.running), false)
  expectReport(fixture, 'missingAfterRelaunch', 'unknown', 'unknown')
  expectReport(fixture, 'wrongRevision', 'unknown', 'unknown')
  current.shareGeneration = 2
  assert.equal(fixture.read(), null)
  assert.equal(fixture.ingest(reports.wrongRevision), false)
  expectReport(fixture, 'wrongGeneration', 'unknown', 'unknown')
  expectReport(fixture, 'expiredHeartbeat', 'unknown', 'unknown')
  expectReport(fixture, 'recovered', 'running', 'active')
  expectReport(fixture, 'paused', 'paused', 'stale', true)
  expectReport(fixture, 'resumed', 'running', 'active')
  expectReport(fixture, 'stopped', 'stopped', 'stopped')
  assert.equal(fixture.ingest(reports.queuedBeforeStop), false)
  assert.equal(fixture.read()?.display, 'stopped')
  assert.equal(fixture.allowsInput(), false)
})

test('trusted intervention clears active Swift evidence and fences queued reports', options, () => {
  const fixture = loadIOSShareRoundtrip(path)
  const { current, reports } = fixture
  Object.assign(current, { role: 'share', observationEpoch: 3, shareGeneration: 2 })
  expectReport(fixture, 'recovered', 'running', 'active')
  current.observationAllowed = false
  assert.equal(fixture.read(), null)
  assert.equal(fixture.allowsInput(), false)
  assert.equal(fixture.ingest(reports.resumed), false)
  current.observationAllowed = true
  assert.equal(fixture.ingest(reports.resumed), false)
  assert.equal(fixture.read(), null)
  assert.equal(fixture.allowsInput(), false)
})
