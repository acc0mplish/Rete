import assert from 'node:assert/strict'
import { createMobileReportRegistry } from '../registry/mobile-report.mjs'
import { validReport } from '../registry/mobile-state.mjs'

export function verifyAndroidLifecycleReports(stdout) {
  assert.doesNotMatch(stdout, /private-/)
  const reports = stdout.trimEnd().split('\n').map(line => JSON.parse(line))
  const target = { organizationId: 'org', siteId: 'site', deviceId: 'device', generation: 1 }
  const current = {
    ...target, platform: 'android', role: 'share', observationEpoch: 1, shareGeneration: 1,
    deviceActive: true, observationAllowed: true, canInput: true
  }
  const registry = createMobileReportRegistry({
    lookupCurrent: actor => ({ ...current, canReport: actor === 'reporter', canRead: actor === 'viewer' }),
    clock: () => 50_000
  })
  const expected = [
    [1, 1, 1, 1, 'requesting', false, 'unknown', 'stale', 'unknown'],
    [1, 1, 2, 1, 'stopped', false, 'unknown', 'stopped', 'disabled'],
    [1, 1, 3, 2, 'requesting', true, 'enabled', 'unknown', 'unknown'],
    [1, 1, 4, 2, 'approved', true, 'enabled', 'unknown', 'unknown'],
    [1, 1, 5, 2, 'sharing', true, 'enabled', 'active', 'enabled'],
    [1, 1, 6, 2, 'stopped', true, 'unknown', 'stopped', 'disabled'],
    [1, 1, 7, 3, 'requesting', true, 'enabled', 'unknown', 'unknown'],
    [1, 1, 8, 3, 'stopped', true, 'unknown', 'stopped', 'disabled'],
    [1, 1, 9, 4, 'requesting', true, 'enabled', 'unknown', 'unknown'],
    [2, 2, 1, 1, 'requesting', true, 'enabled', 'unknown', 'unknown'],
    [2, 2, 2, 1, 'approved', true, 'enabled', 'unknown', 'unknown'],
    [2, 2, 3, 1, 'sharing', true, 'unknown', 'active', 'unknown'],
    [2, 2, 4, 1, 'sharing', true, 'enabled', 'active', 'enabled'],
    [2, 2, 5, 1, 'sharing', true, 'disabled', 'active', 'disabled'],
    [2, 2, 6, 1, 'sharing', true, 'enabled', 'active', 'enabled'],
    [2, 2, 7, 1, 'sharing', false, 'unknown', 'stale', 'unknown'],
    [2, 2, 8, 1, 'sharing', true, 'unknown', 'active', 'unknown'],
    [2, 2, 9, 1, 'sharing', true, 'enabled', 'active', 'enabled'],
    [2, 2, 10, 1, 'sharing', true, 'unknown', 'active', 'unknown'],
    [2, 2, 11, 1, 'sharing', true, 'enabled', 'active', 'enabled'],
    [2, 2, 12, 1, 'sharing', true, 'unknown', 'active', 'unknown'],
    [2, 2, 13, 1, 'stopped', true, 'unknown', 'stopped', 'disabled']
  ]
  assert.equal(reports.length, expected.length)

  for (const [index, report] of reports.entries()) {
    const [generation, observationEpoch, sequence, shareGeneration, phase, resumed, accessibility,
      display, input] = expected[index]
    const binding = { ...target, generation }
    Object.assign(current, { generation, observationEpoch, shareGeneration })
    assert.equal(validReport(report), true)
    assert.deepEqual(report, {
      ...binding, observationEpoch, sequence, shareGeneration, phase, resumed, accessibility,
      platform: 'android', role: 'share'
    })
    assert.equal(registry.ingest('viewer', report), false)
    assert.equal(registry.ingest('reporter', report), true)
    assert.equal(registry.ingest('reporter', report), false)
    if (phase === 'sharing' && reports[index - 1].accessibility === 'enabled') {
      assert.equal(registry.ingest('reporter', reports[index - 1]), false)
    }
    assert.deepEqual(registry.read('viewer', binding), {
      ...binding, observationEpoch, sequence, platform: 'android', role: 'share',
      display, input, lastSeenAt: 50_000, delayed: !resumed
    })
    assert.equal(registry.allowsInput('viewer', binding), input === 'enabled')
    if (phase === 'stopped') {
      assert.equal(registry.ingest('reporter', { ...report, sequence: sequence + 1, phase: 'sharing' }), false)
    }
    if (generation === 2) {
      assert.equal(registry.read('viewer', target), null)
      assert.equal(registry.ingest('reporter', reports[8]), false)
    }
  }
}
