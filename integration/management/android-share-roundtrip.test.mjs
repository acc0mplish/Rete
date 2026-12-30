import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { accessSync, constants, statSync } from 'node:fs'
import test from 'node:test'
import { createMobileReportRegistry } from './registry/mobile-report.mjs'
import { validReport } from './registry/mobile-state.mjs'

const jar = process.env.RETE_ANDROID_SHARE_FIXTURE_JAR
const options = { skip: jar === undefined && 'Compile the JVM fixture and set RETE_ANDROID_SHARE_FIXTURE_JAR' }

test('Android JVM wire reports round-trip through the mobile registry', options, () => {
  assert.ok(jar?.trim(), 'Set RETE_ANDROID_SHARE_FIXTURE_JAR as documented in android-share-report.md')
  assert.ok(statSync(jar).isFile(), 'Expected an Android fixture JAR file')
  accessSync(jar, constants.R_OK)
  const stdout = execFileSync('java', ['-jar', jar], { encoding: 'utf8' })
  assert.doesNotMatch(stdout, /private-first|private-second/)
  const reports = stdout.trimEnd().split('\n').map(line => JSON.parse(line))
  assert.equal(reports.length, 12)
  const [request, approved, sharing, background, expired, disabled, stop, replay,
    lateConsent, regrant, replacement, controller] = reports
  for (const report of reports) assert.equal(validReport(report), true)

  const target = { organizationId: 'org', siteId: 'site', deviceId: 'device', generation: 1 }
  const nextTarget = { ...target, generation: 2 }
  const current = {
    ...target, platform: 'android', role: 'share', observationEpoch: 1, shareGeneration: 1,
    deviceActive: true, observationAllowed: true, canInput: true
  }
  let now = 50_000
  const registry = createMobileReportRegistry({
    lookupCurrent: actor => ({
      ...current, canReport: actor === 'reporter', canRead: actor === 'viewer'
    }),
    clock: () => now
  })
  const ingest = report => registry.ingest('reporter', report)
  function observe(report, display, input, delayed = false, binding = target) {
    assert.equal(ingest(report), true)
    assert.deepEqual(registry.read('viewer', binding), {
      ...binding, observationEpoch: report.observationEpoch, sequence: report.sequence,
      platform: 'android', role: report.role, display, input, lastSeenAt: now, delayed
    })
    assert.equal(registry.allowsInput('viewer', binding), display === 'active' && input === 'enabled')
  }

  assert.equal(request.phase, 'requesting')
  observe(request, 'unknown', 'unknown')
  assert.equal(approved.phase, 'approved')
  observe(approved, 'unknown', 'unknown')
  observe(sharing, 'active', 'enabled')
  assert.equal(ingest(sharing), false)
  now += 10_000
  const aged = registry.read('viewer', target)
  assert.equal(aged.lastSeenAt, 50_000)
  assert.equal(aged.display, 'stale')
  assert.equal(aged.delayed, true)
  assert.equal(registry.allowsInput('viewer', target), false)

  assert.equal(background.accessibility, 'unknown')
  observe(background, 'stale', 'unknown', true)
  observe(expired, 'active', 'unknown')
  observe(disabled, 'active', 'disabled')
  observe(stop, 'stopped', 'disabled')
  assert.ok(replay.sequence > stop.sequence)
  assert.equal(replay.phase, 'sharing')
  assert.equal(ingest(replay), false)
  assert.equal(registry.read('viewer', target).display, 'stopped')

  current.shareGeneration = 2
  assert.equal(registry.read('viewer', target), null)
  assert.equal(lateConsent.phase, 'requesting')
  observe(lateConsent, 'unknown', 'unknown')
  observe(regrant, 'active', 'disabled')

  current.generation = 2
  current.shareGeneration = 1
  assert.equal(registry.read('viewer', target), null)
  assert.equal(ingest(regrant), false)
  assert.equal(replacement.phase, 'unknown')
  observe(replacement, 'unknown', 'unknown', false, nextTarget)

  current.observationEpoch = 2
  current.role = 'controller'
  assert.equal(registry.read('viewer', nextTarget), null)
  assert.equal(ingest(replacement), false)
  assert.deepEqual(controller, {
    ...nextTarget, observationEpoch: 2, sequence: 1, platform: 'android', role: 'controller'
  })
  observe(controller, 'not-applicable', 'not-applicable', false, nextTarget)
})
