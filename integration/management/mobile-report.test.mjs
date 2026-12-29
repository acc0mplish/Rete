import assert from 'node:assert/strict'
import test from 'node:test'
import { createMobileReportRegistry } from './registry/mobile-report.mjs'

const target = { organizationId: 'org', siteId: 'site', deviceId: 'device', generation: 1 }
const report = {
  ...target, platform: 'android', role: 'share', observationEpoch: 1, sequence: 1,
  shareGeneration: 1, phase: 'sharing', resumed: true, accessibility: 'enabled'
}

function fixture() {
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
  return { current, registry, advance: millis => { now += millis } }
}

test('authorized read returns the exact frozen DTO with receipt time', () => {
  const { registry } = fixture()
  assert.equal(registry.read('viewer', target), null)
  assert.equal(registry.ingest('reporter', report), true)
  const dto = registry.read('viewer', target)
  assert.deepEqual(dto, {
    ...target, platform: 'android', role: 'share',
    observationEpoch: 1, sequence: 1, display: 'active', input: 'enabled', lastSeenAt: 50_000, delayed: false
  })
  assert.equal(Object.isFrozen(dto), true)
  assert.throws(() => { dto.input = 'disabled' }, TypeError)
  assert.equal(registry.read('reporter', target), null)
})

test('strict report whitelist rejects malformed scalars and additional data', () => {
  const { registry } = fixture()
  const getter = Object.defineProperty({ ...report }, 'sequence', {
    get() { assert.fail('report accessor executed') }
  })
  for (const invalid of [
    null, [], getter, { ...report, extra: undefined }, { ...report, lastSeenAt: 1 },
    { ...report, sequence: 2 ** 53 }, { ...report, observationEpoch: 0 },
    { ...report, deviceId: 'x'.repeat(129) }, { ...report, generation: '1' },
    { ...report, accessibility: true }, { ...report, shareGeneration: '1' },
    { ...report, [Symbol('extra')]: true }
  ]) {
    assert.equal(registry.ingest('reporter', invalid), false)
  }
  assert.equal(registry.read('viewer', target), null)
})

test('scope, actor, bound generation and trusted share generation are checked independently', () => {
  const { current, registry } = fixture()
  assert.equal(registry.ingest('viewer', report), false)
  assert.equal(registry.ingest('reporter', report), true)
  for (const mismatch of [
    { organizationId: 'other' }, { siteId: 'other' }, { deviceId: 'other' }, { generation: 2 }
  ]) {
    assert.equal(registry.read('viewer', { ...target, ...mismatch }), null)
    assert.equal(registry.ingest('reporter', { ...report, ...mismatch, sequence: 2 }), false)
  }
  current.shareGeneration = 2
  assert.equal(registry.read('viewer', target), null)
  assert.equal(registry.ingest('reporter', { ...report, sequence: 2 }), false)
  current.generation = 2
  assert.equal(registry.read('viewer', target), null)
  assert.equal(registry.ingest('reporter', report), false)
  assert.equal(registry.ingest('reporter', { ...report, generation: 2, shareGeneration: 2 }), true)
})

for (const flag of ['observationAllowed', 'deviceActive']) {
  test(`trusted ${flag} loss fences queued reports until a new epoch`, () => {
    const { current, registry } = fixture()
    assert.equal(registry.ingest('reporter', report), true)
    current[flag] = false
    assert.equal(registry.read('viewer', target), null)
    assert.equal(registry.ingest('reporter', { ...report, sequence: 2 }), false)
    current[flag] = true
    assert.equal(registry.ingest('reporter', { ...report, sequence: 2 }), false)
    current.observationEpoch = 2
    assert.equal(registry.ingest('reporter', { ...report, sequence: 3 }), false)
    assert.equal(registry.read('viewer', target), null)
    assert.equal(registry.ingest('reporter', { ...report, observationEpoch: 2 }), true)
    assert.equal(registry.read('viewer', target)?.display, 'active')
  })
}

test('duplicate and out-of-order reports cannot refresh receipt time', () => {
  const { registry, advance } = fixture()
  assert.equal(registry.ingest('reporter', { ...report, sequence: 2 }), true)
  advance(9_999)
  assert.equal(registry.ingest('reporter', report), false)
  assert.equal(registry.ingest('reporter', { ...report, sequence: 2 }), false)
  assert.equal(registry.read('viewer', target)?.display, 'active')
  advance(1)
  assert.deepEqual(registry.read('viewer', target), {
    ...target, platform: 'android', role: 'share',
    observationEpoch: 1, sequence: 2, display: 'stale', input: 'unknown', lastSeenAt: 50_000, delayed: true
  })
  assert.equal(registry.allowsInput('viewer', target), false)
})

test('trusted epoch rotation fences queued reports even without a read during denial', () => {
  const { current, registry } = fixture()
  assert.equal(registry.ingest('reporter', report), true)
  current.observationEpoch = 2
  assert.equal(registry.read('viewer', target), null)
  assert.equal(registry.ingest('reporter', { ...report, sequence: 2 }), false)
  assert.equal(registry.ingest('reporter', { ...report, observationEpoch: 2 }), true)
})

test('same device ID in separate sites keeps distinct accepted samples and replay fences', () => {
  const other = { ...target, siteId: 'second' }
  const registry = createMobileReportRegistry({
    lookupCurrent: (actor, scope) => actor === scope.siteId ? {
      ...scope, generation: 1, platform: 'android', role: 'share',
      observationEpoch: 1, shareGeneration: 1, deviceActive: true,
      observationAllowed: true, canRead: true, canReport: true
    } : null,
    clock: () => 50_000
  })
  assert.equal(registry.ingest('site', { ...report, phase: 'stopped' }), true)
  assert.equal(registry.ingest('second', { ...report, ...other }), true)
  assert.equal(registry.read('site', target)?.display, 'stopped')
  assert.equal(registry.read('second', other)?.display, 'active')
  assert.equal(registry.read('site', other), null)
  assert.equal(registry.read('second', target), null)
})

test('lost reader authorization clears the projection and rejects input', () => {
  let authorized = true
  const registry = createMobileReportRegistry({
    lookupCurrent: actor => {
      if (actor === 'viewer' && !authorized) return null
      return {
        ...target, platform: 'android', role: 'share', observationEpoch: 1, shareGeneration: 1,
        deviceActive: true, observationAllowed: true, canReport: actor === 'reporter',
        canRead: actor === 'viewer', canInput: actor === 'viewer'
      }
    },
    clock: () => 50_000
  })
  assert.equal(registry.ingest('reporter', report), true)
  assert.equal(registry.allowsInput('viewer', target), true)
  authorized = false
  assert.equal(registry.read('viewer', target), null)
  assert.equal(registry.allowsInput('viewer', target), false)
})

test('delayed projections retain their original scope across viewer changes', () => {
  for (const change of [{ organizationId: 'next' }, { siteId: 'next' }]) {
    const { current, registry, advance } = fixture()
    assert.equal(registry.ingest('reporter', report), true)
    advance(10_000)
    const old = registry.read('viewer', target)
    assert.equal(old.delayed, true)
    Object.assign(current, change)
    const next = { ...target, ...change }
    assert.equal(registry.read('viewer', target), null)
    assert.equal(registry.read('viewer', next), null)
    assert.equal(registry.ingest('reporter', { ...report, ...change }), true)
    const fresh = registry.read('viewer', next)
    for (const key of Object.keys(target)) {
      assert.equal(old[key], target[key])
      assert.equal(fresh[key], next[key])
    }
    assert.equal(fresh.delayed, false)
  }
})

test('proxy cannot change sequence and equal receipt times preserve stop ordering', () => {
  const { registry } = fixture()
  let reads = 0
  const changing = new Proxy(report, {
    get(target, key) { return key === 'sequence' ? ++reads : target[key] }
  })
  assert.equal(registry.ingest('reporter', changing), false)
  assert.equal(reads, 0)
  assert.ok(registry.ingest('reporter', report))
  const active = registry.read('viewer', target)
  assert.ok(registry.ingest('reporter', { ...report, phase: 'stopped', sequence: 2 }))
  const stopped = registry.read('viewer', target)
  assert.equal(stopped.lastSeenAt, active.lastSeenAt)
  assert.equal(stopped.observationEpoch, active.observationEpoch)
  assert.ok(stopped.sequence > active.sequence)
  assert.equal(stopped.display, 'stopped')
  assert.equal(registry.allowsInput('viewer', target), false)
})

test('trusted reads fence earlier activations before any replacement report', () => {
  for (const field of ['generation', 'observationEpoch']) {
    const { registry, current } = fixture()
    assert.ok(registry.ingest('reporter', report))
    current[field] = 2
    assert.equal(registry.read('viewer', { ...target, generation: current.generation }), null)
    current[field] = 1
    assert.equal(registry.read('viewer', target), null)
    assert.equal(registry.allowsInput('viewer', target), false)
    assert.equal(registry.ingest('reporter', { ...report, sequence: 99 }), false)
  }
})
