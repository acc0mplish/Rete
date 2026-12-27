import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createRegistry } from './registry.mjs'

const admin = { id: 'admin', label: 'Admin', role: 'admin', issuer: 'issuer', subject: 'admin', sites: [] }
const device = { id: 'pc1', name: 'PC 1', site: 'a', generation: 1, fingerprint: 'a'.repeat(64) }
const replacement = { ...device, generation: 2, fingerprint: 'b'.repeat(64) }
const forbidden = { status: 403, code: 'forbidden' }
const invalid = { status: 400, code: 'invalid-readiness' }

function setup(t) {
  const directory = mkdtempSync(join(tmpdir(), 'rete-readiness-'))
  const db = join(directory, 'fleet.sqlite')
  const registries = []
  t.after(() => {
    for (const registry of registries.reverse()) registry.close()
    rmSync(directory, { recursive: true, force: true })
  })
  return {
    open(devices = [device], collectionOutages) {
      const registry = createRegistry({
        db, devices, collectionOutages,
        organization: { id: 'org', label: 'Organization' },
        sites: [{ id: 'a', label: 'Site A' }, { id: 'b', label: 'Site B' }],
        members: [admin],
      })
      registries.push(registry)
      return registry
    },
    snapshot: () => readFileSync(db),
  }
}

const body = (localSequence, { id, generation } = device) => ({ id, generation, localSequence })
const check = (registry, localSequence, target = device) =>
  registry.reportReadiness(target.fingerprint, body(localSequence, target))
const expected = (state, hasReport = false, collectionOutage = false) =>
  ({ state, hasReport, collectionOutage })
const report = (registry, sequence, { id, generation, fingerprint } = device) =>
  registry.report(fingerprint, { id, generation, sequence, os: 'linux', version: '1.0.0' })

test('readiness compares local and stored sequence without changing persisted state', t => {
  const { open, snapshot } = setup(t)
  const registry = open()
  const empty = snapshot()
  assert.deepEqual(check(registry, null), expected('initial'))
  assert.deepEqual(check(registry, 1), expected('ahead'))
  assert.deepEqual(check(registry, Number.MAX_SAFE_INTEGER - 1), expected('ahead'))
  assert.deepEqual(snapshot(), empty)

  assert.deepEqual(report(registry, 2), { accepted: true })
  const reported = snapshot()
  for (const [sequence, state] of [[null, 'behind'], [1, 'behind'], [2, 'current'], [3, 'ahead']]) {
    assert.deepEqual(check(registry, sequence), expected(state, true))
  }
  assert.deepEqual(snapshot(), reported)
})

test('suspension takes precedence and is independent of collection outage', t => {
  const { open, snapshot } = setup(t)
  const registry = open([device], [{ site: device.site, lastConfirmedAt: null }])
  assert.deepEqual(check(registry, null), expected('initial', false, true))
  assert.deepEqual(report(registry, 2), { accepted: true })
  assert.deepEqual(check(registry, 2), expected('current', true, true))
  const { revision } = registry.detail(admin, device.id).device.reportControl
  registry.controlReport(admin, device.id, { action: 'suspend', revision })
  const suspended = snapshot()
  for (const sequence of [null, 1, 2, 3]) {
    assert.deepEqual(check(registry, sequence), expected('suspended', true, true))
  }
  assert.throws(() => report(registry, 3), forbidden)
  assert.deepEqual(snapshot(), suspended)
  const restoredCollection = open()
  assert.deepEqual(check(restoredCollection, 2), expected('suspended', true))
})

test('readiness rejects malformed bodies and unmatched certificate bindings', t => {
  const { open, snapshot } = setup(t)
  const registry = open()
  const valid = body(null)
  const before = snapshot()
  for (const input of [
    null, undefined, [], 'bad', { id: device.id, generation: 1 },
    { ...valid, extra: true }, { ...valid, id: '' }, { ...valid, id: 1 },
    ...[0, -1, 1.5, '1', Number.MAX_SAFE_INTEGER + 1].map(generation => ({ ...valid, generation })),
    ...[undefined, 0, -1, 1.5, '1', NaN, Infinity, Number.MAX_SAFE_INTEGER].map(sequence => body(sequence)),
  ]) {
    assert.throws(() => registry.reportReadiness(device.fingerprint, input), invalid)
  }
  assert.throws(() => registry.reportReadiness(device.fingerprint, { ...valid, id: 'unknown' }), forbidden)
  assert.throws(() => registry.reportReadiness(device.fingerprint, { ...valid, generation: 2 }), forbidden)
  assert.throws(() => registry.reportReadiness(replacement.fingerprint, valid), forbidden)
  assert.deepEqual(snapshot(), before)
})

test('site moves preserve sequence and invalidate the old site binding', t => {
  const { open } = setup(t)
  const original = open()
  assert.deepEqual(report(original, 4), { accepted: true })
  const moved = { ...device, site: 'b' }
  const destination = open([moved], [{ site: device.site, lastConfirmedAt: null }])
  assert.throws(() => check(original, 4), forbidden)
  assert.deepEqual(check(destination, 4, moved), expected('current'))
  assert.deepEqual(check(destination, null, moved), expected('behind'))
})

test('retirement denies readiness and re-enrollment resets sequence and report presence', t => {
  const { open } = setup(t)
  const original = open()
  assert.deepEqual(report(original, 4), { accepted: true })
  const retired = open([])
  assert.throws(() => check(original, 4), forbidden)
  assert.throws(() => check(retired, 4), forbidden)

  const reEnrolled = open([replacement])
  assert.throws(() => check(reEnrolled, 4), forbidden)
  assert.throws(() => reEnrolled.reportReadiness(device.fingerprint, body(null, replacement)), forbidden)
  assert.throws(() => reEnrolled.reportReadiness(replacement.fingerprint, body(4)), forbidden)
  assert.deepEqual(check(reEnrolled, null, replacement), expected('initial'))
  assert.deepEqual(report(reEnrolled, 1, replacement), { accepted: true })
})
