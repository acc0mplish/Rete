import assert from 'node:assert/strict'
import test from 'node:test'
import { loadIOSLifecycleReport } from './tests/ios-lifecycle-report.mjs'

const path = process.env.RETE_IOS_LIFECYCLE_FIXTURE
const keys = [
  'deviceId', 'generation', 'observationEpoch', 'organizationId', 'phase',
  'platform', 'role', 'sequence', 'shareGeneration', 'siteId'
]

test('Swift lifecycle observations reach the registry with generation and stop fences', {
  skip: !path && 'Compile the Swift lifecycle fixture and set RETE_IOS_LIFECYCLE_FIXTURE'
}, () => {
  const fixture = loadIOSLifecycleReport(path)
  const { current, reports } = fixture
  assert.deepEqual(Object.keys(reports).sort(), [
    'expired', 'paused', 'replacementRunning', 'restarted', 'resumed', 'running', 'starting', 'stopped'
  ])

  function accept(name, sequence, phase, display) {
    const report = reports[name]
    assert.deepEqual(Object.keys(report).sort(), keys, name)
    assert.equal(report.sequence, sequence, name)
    assert.equal(report.phase, phase, name)
    assert.equal(fixture.ingest(report), true, name)
    const state = fixture.read()
    assert.equal(state?.sequence, sequence, name)
    assert.equal(state?.display, display, name)
    assert.equal(state?.input, 'view-only', name)
    assert.equal(fixture.allowsInput(), false, name)
  }

  accept('starting', 1, 'starting', 'unknown')
  accept('running', 2, 'running', 'active')
  accept('paused', 3, 'paused', 'stale')
  accept('resumed', 4, 'running', 'active')
  accept('expired', 5, 'unknown', 'unknown')

  Object.assign(current, { observationEpoch: 2, shareGeneration: 2 })
  assert.equal(fixture.read(), null)
  assert.equal(fixture.ingest(reports.resumed), false)
  accept('restarted', 1, 'starting', 'unknown')
  accept('replacementRunning', 2, 'running', 'active')
  accept('stopped', 3, 'stopped', 'stopped')
  assert.equal(fixture.ingest({ ...reports.replacementRunning, sequence: 4 }), false)
  assert.equal(fixture.read()?.display, 'stopped')
  assert.equal(fixture.allowsInput(), false)
})
