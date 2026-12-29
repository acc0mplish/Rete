import assert from 'node:assert/strict'
import test from 'node:test'
import { createMobileReportRegistry } from './registry/mobile-report.mjs'

const target = { organizationId: 'org', siteId: 'site', deviceId: 'device', generation: 3 }

function fixture(platform, role) {
  let now = 100_000
  const current = {
    ...target, platform, role, observationEpoch: 4, shareGeneration: 8,
    deviceActive: true, observationAllowed: true, canRead: true, canReport: true, canInput: true
  }
  const registry = createMobileReportRegistry({ lookupCurrent: () => current, clock: () => now })
  let sequence = 0
  return {
    current,
    advance: millis => { now += millis },
    ingest: fields => registry.ingest('synthetic', {
      ...target, platform, role, observationEpoch: current.observationEpoch, sequence: ++sequence,
      ...(role === 'share' ? { shareGeneration: current.shareGeneration } : {}),
      ...fields
    }),
    read: () => registry.read('synthetic', target),
    allowsInput: () => registry.allowsInput('synthetic', target)
  }
}

test('rollback cannot revive an expired share before another accepted report', () => {
  for (const platform of ['android', 'ios']) {
    const { ingest, read, allowsInput, advance } = fixture(platform, 'share')
    const android = platform === 'android'
    const report = android ? { phase: 'sharing', resumed: true, accessibility: 'enabled' }
      : { phase: 'running' }
    assert.equal(ingest(report), true)
    assert.equal(allowsInput(), android)
    advance(android ? 10_000 : 6_000)
    if (android) assert.equal(allowsInput(), false)
    else assert.equal(read()?.display, 'stale')
    advance(-1)
    assert.equal(allowsInput(), false)
    assert.equal(read()?.display, 'stale')
    assert.equal(ingest({ ...report, sequence: 1 }), false)
    assert.equal(read()?.delayed, true)
    assert.equal(ingest(report), true)
    assert.equal(read()?.display, 'active')
    assert.equal(allowsInput(), android)
  }
})

test('Android screen consent, accessibility readiness and input grant stay independent', () => {
  const { current, ingest, read, allowsInput } = fixture('android', 'share')
  for (const phase of ['requesting', 'approved']) {
    assert.equal(ingest({ phase, resumed: true, accessibility: 'enabled' }), true)
    assert.equal(read()?.display, 'unknown')
    assert.equal(read()?.input, 'unknown')
    assert.equal(allowsInput(), false)
  }
  assert.equal(ingest({ phase: 'sharing', resumed: true, accessibility: 'disabled' }), true)
  assert.equal(read()?.display, 'active')
  assert.equal(allowsInput(), false)
  assert.equal(ingest({ phase: 'sharing', resumed: true, accessibility: 'enabled' }), true)
  assert.equal(allowsInput(), true)
  current.canInput = false
  assert.equal(allowsInput(), false)
  current.canInput = true
  assert.equal(ingest({ phase: 'sharing', resumed: false, accessibility: 'enabled' }), true)
  assert.equal(read()?.display, 'stale')
  assert.equal(read()?.input, 'unknown')
  assert.equal(read()?.delayed, true)
  assert.equal(allowsInput(), false)
})

test('a stopped share rejects later sequences and regrant on the same share generation', () => {
  const { current, ingest, read, allowsInput } = fixture('android', 'share')
  const start = { phase: 'sharing', resumed: true, accessibility: 'enabled' }
  assert.equal(ingest(start), true)
  assert.equal(ingest({ ...start, phase: 'stopped' }), true)
  assert.equal(read()?.display, 'stopped')
  assert.equal(read()?.input, 'disabled')
  assert.equal(ingest(start), false)
  assert.equal(allowsInput(), false)
  current.observationEpoch += 1
  assert.equal(ingest(start), false)
  current.shareGeneration += 1
  assert.equal(ingest(start), true)
  assert.equal(allowsInput(), true)
})

test('iOS broadcast is always view-only, including paused, expired and stopped reports', () => {
  const { ingest, read, allowsInput, advance } = fixture('ios', 'share')
  for (const [phase, display] of [
    ['starting', 'unknown'], ['running', 'active'], ['paused', 'stale'], ['running', 'active']
  ]) {
    assert.equal(ingest({ phase }), true)
    assert.equal(read()?.display, display)
    assert.equal(read()?.input, 'view-only')
    assert.equal(allowsInput(), false)
  }
  assert.equal(ingest({ phase: 'running', accessibility: 'enabled' }), false)
  advance(5_999)
  assert.equal(read()?.display, 'active')
  advance(1)
  assert.equal(read()?.display, 'stale')
  assert.equal(read()?.lastSeenAt, 100_000)
  assert.equal(read()?.input, 'view-only')
  assert.equal(allowsInput(), false)
  assert.equal(ingest({ phase: 'stopped' }), true)
  assert.equal(read()?.display, 'stopped')
  assert.equal(read()?.input, 'view-only')
  assert.equal(allowsInput(), false)
  assert.equal(ingest({ phase: 'running' }), false)
})

for (const platform of ['android', 'ios']) {
  test(`${platform} controller observation carries no screen or input state`, () => {
    const { ingest, read, allowsInput, advance } = fixture(platform, 'controller')
    assert.equal(ingest({ phase: 'sharing' }), false)
    assert.equal(ingest({}), true)
    assert.deepEqual(read(), {
      ...target, observationEpoch: 4, sequence: 2, platform, role: 'controller', display: 'not-applicable',
      input: 'not-applicable', lastSeenAt: 100_000, delayed: false
    })
    assert.equal(allowsInput(), false)
    advance(10_000)
    assert.equal(read()?.delayed, true)
    assert.equal(read()?.lastSeenAt, 100_000)
    assert.equal(allowsInput(), false)
  })
}

test('recovery after reversed receipt time cannot revive input or a stopped generation', () => {
  for (const phase of ['stopped', 'approved']) {
    const { current, ingest, advance, read, allowsInput } = fixture('android', 'share')
    const active = { phase: 'sharing', resumed: true, accessibility: 'enabled' }
    assert.ok(ingest(active))
    assert.ok(allowsInput())
    advance(-5)
    assert.equal(ingest({ ...active, phase }), false)
    assert.equal(ingest(active), false)
    advance(6)
    assert.equal(read(), null)
    assert.equal(allowsInput(), false)
    assert.equal(ingest({ ...active, sequence: 2 }), false)
    if (phase === 'stopped') {
      assert.equal(ingest(active), false)
      current.shareGeneration++
    }
    assert.ok(ingest(active))
    assert.ok(allowsInput())
    assert.ok(ingest({ ...active, phase: 'stopped' }))
    const stopped = read()
    advance(10_000)
    assert.deepEqual(read(), { ...stopped, delayed: true })
    assert.equal(allowsInput(), false)
  }
})
