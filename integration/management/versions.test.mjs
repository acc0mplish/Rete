import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createRegistry } from './registry.mjs'

const start = Date.parse('2026-12-27T00:00:00.000Z')
const admin = { id: 'admin', role: 'admin', issuer: 'issuer', subject: 'admin', sites: ['s1', 's2'] }
const viewer = { ...admin, id: 'viewer', role: 'viewer', subject: 'viewer', sites: ['s1'] }
const invalidQuery = { status: 400, code: 'invalid-query' }
const expired = { status: 400, code: 'cursor-expired' }

function fixture(t) {
  t.mock.timers.enable({ apis: ['Date'], now: start })
  const directory = mkdtempSync(join(tmpdir(), 'rete-versions-'))
  const db = join(directory, 'fleet.sqlite')
  const devices = ['Desk A', 'Desk B', 'Desk C', 'Lab D', 'Lab E', 'Desk F'].map((name, index) => ({
    id: `pc${index + 1}`, name, site: index === 5 ? 's2' : 's1', generation: 1,
    fingerprint: String(index + 1).repeat(64),
  }))
  const config = {
    db, devices, members: [admin, viewer],
    organization: { id: 'org', label: 'Organization' },
    sites: [{ id: 's1', label: 'Seoul' }, { id: 's2', label: 'Busan' }],
    plannedAssets: [{ id: 'planned', name: 'Desk planned', site: 's1' }],
  }
  let registry
  function close() {
    registry?.close()
    registry = undefined
  }
  t.after(() => {
    close()
    rmSync(directory, { recursive: true, force: true })
  })
  return {
    db,
    open(overrides) {
      close()
      registry = createRegistry({ ...config, ...overrides })
      return registry
    },
    report(index, version, os = 'linux', sequence = 1) {
      const { id, generation, fingerprint } = devices[index - 1]
      assert.deepEqual(registry.report(fingerprint, { id, generation, sequence, os, version }), { accepted: true })
    },
  }
}

const page = (registry, query, member = viewer) => registry.list(member, new URLSearchParams(query))
const detail = (registry, id, member = viewer) => registry.detail(member, id).device
const ids = result => result.items.map(row => row.id)
const counts = (below, met, unknown, unconfigured) => ({ below, met, unknown, unconfigured })

test('targets share report SemVer validation and invalid targets leave the DB unopened', t => {
  const fleet = fixture(t)
  for (const versionTargets of [
    null, [], '1.0.0', { android: '1.0.0' }, { linux: null }, { linux: 1 },
    { linux: 'v1.0.0' }, { linux: '01.0.0' }, { linux: '1.0.0-01' },
    { linux: '1.0.0+' }, { linux: '1.0.0+' + 'a'.repeat(123) },
  ]) {
    assert.throws(() => fleet.open({ versionTargets }), { status: 400, code: 'invalid-version-targets' })
    assert.equal(existsSync(fleet.db), false)
  }
  const version = '1.0.0+01'.padEnd(128, 'a')
  const registry = fleet.open({ versionTargets: { linux: version } })
  fleet.report(1, version)
  assert.deepEqual(detail(registry, 'pc1').versionTarget, { target: version, state: 'met' })
})

test('SemVer precedence ignores build metadata and compares large numeric identifiers exactly', t => {
  const fleet = fixture(t)
  const target = '9007199254740993.0.0-rc.9007199254740993+target'
  const registry = fleet.open({ versionTargets: { linux: target } })
  const samples = [
    ['9007199254740992.999.999', 'below'],
    ['9007199254740993.0.0-rc.9007199254740992', 'below'],
    ['9007199254740993.0.0-rc.9007199254740993+reported', 'met'],
    ['9007199254740993.0.0-rc.9007199254740994', 'met'],
    ['9007199254740993.0.0-rc.alpha', 'met'],
    ['9007199254740993.0.0-rc', 'below'],
    ['9007199254740993.0.0-rc.9007199254740993.0', 'met'],
    ['9007199254740993.0.0', 'met'],
  ]
  for (const [index, [version, state]] of samples.entries()) {
    fleet.report(1, version, 'linux', index + 1)
    const expected = { target, state }
    assert.deepEqual(detail(registry, 'pc1').versionTarget, expected, version)
    assert.deepEqual(page(registry, { q: 'pc1' }).items[0].versionTarget, expected, version)
  }
})

test('counts layer authorization, search, site, group, OS, version state and report status', t => {
  const fleet = fixture(t)
  const registry = fleet.open({ versionTargets: { linux: '2.0.0' } })
  fleet.report(1, '1.0.0')
  fleet.report(2, '2.0.0+build')
  fleet.report(3, '1.0.0', 'macos')
  fleet.report(4, '1.9.0')
  fleet.report(6, '1.0.0')
  assert.deepEqual(detail(registry, 'pc3').versionTarget, { target: null, state: 'unconfigured' })
  assert.deepEqual(detail(registry, 'pc5').versionTarget, { target: null, state: 'unknown' })
  assert.throws(() => detail(registry, 'pc6'), { status: 404, code: 'not-found' })
  assert.deepEqual(page(registry).versionCounts, counts(2, 1, 1, 1))
  assert.deepEqual(page(registry, {}, admin).versionCounts, counts(3, 1, 1, 1))
  assert.deepEqual(page(registry, { site: 's2' }).versionCounts, counts(0, 0, 0, 0))
  assert.deepEqual(page(registry, { q: 'Desk', os: 'linux' }).versionCounts, counts(1, 1, 0, 0))
  assert.deepEqual(page(registry, { site: 's1' }, admin).versionCounts, counts(2, 1, 1, 1))
  assert.equal(page(registry).planned, 1)

  assert.deepEqual(registry.assign(admin, {
    targets: ['pc1', 'pc3', 'pc4'].map(id => ({ id, editVersion: detail(registry, id, admin).editVersion })),
    changes: { group: 'Support' },
  }), { updated: 3 })
  const group = detail(registry, 'pc1').group.id
  const parameters = { site: 's1', group, os: 'linux', q: 'Desk', versionState: 'below' }
  assert.deepEqual(ids(page(registry, { ...parameters, status: 'normal' })), ['pc1'])
  const result = page(registry, { ...parameters, status: 'never-reported' })
  assert.deepEqual(result.versionCounts, counts(1, 0, 0, 0))
  assert.deepEqual(result.counts, { normal: 1, delayed: 0, 'long-unreported': 0, 'never-reported': 0, pending: 0 })
  assert.equal(result.total, 0)
  assert.deepEqual(result.items, [])
  const unknown = page(registry, { versionState: 'unknown' })
  assert.deepEqual(ids(unknown), ['pc5'])
  assert.equal(unknown.counts['never-reported'], 1)
  assert.equal(unknown.planned, 0)
})

test('version filters bind continuations and reject duplicate, empty and unknown values', t => {
  const fleet = fixture(t)
  const registry = fleet.open({ versionTargets: { linux: '2.0.0' } })
  fleet.report(1, '1.0.0')
  fleet.report(2, '1.9.0')
  fleet.report(3, '2.0.0')
  const query = { limit: '1', versionState: 'below' }
  const first = page(registry, query)
  assert.deepEqual(ids(first), ['pc1'])
  assert.equal(first.total, 2)
  assert.ok(first.nextCursor)
  const second = page(registry, { ...query, cursor: first.nextCursor })
  assert.deepEqual(ids(second), ['pc2'])
  assert.deepEqual(second.versionCounts, first.versionCounts)
  assert.equal(second.nextCursor, null)
  for (const versionQuery of [{}, { versionState: 'met' }]) {
    assert.throws(() => page(registry, { ...versionQuery, limit: '1', cursor: first.nextCursor }), expired)
  }
  const unfiltered = page(registry, { limit: '1' })
  assert.ok(unfiltered.nextCursor)
  assert.throws(() => page(registry, { ...query, cursor: unfiltered.nextCursor }), expired)
  t.mock.timers.setTime(start + 300_001)
  assert.throws(() => page(registry, { ...query, cursor: first.nextCursor }), expired)
  for (const invalid of ['versionState=old', 'versionState=', 'versionState=below&versionState=below']) {
    assert.throws(() => page(registry, invalid), invalidQuery)
  }
})

test('existing observations survive enabling and disabling targets, independently of outages', t => {
  const fleet = fixture(t)
  let registry = fleet.open()
  fleet.report(1, '1.0.0')
  const previous = detail(registry, 'pc1')
  assert.equal(Object.hasOwn(previous, 'versionTarget'), false)
  assert.equal(Object.hasOwn(page(registry), 'versionCounts'), false)
  assert.throws(() => page(registry, { versionState: 'below' }), invalidQuery)
  t.mock.timers.setTime(start + 901_000)
  const versionTargets = { linux: '2.0.0' }
  registry = fleet.open({ versionTargets })
  assert.equal(detail(registry, 'pc1').reportState, 'long-unreported')

  registry = fleet.open({ versionTargets, collectionOutages: [{ site: 's1', lastConfirmedAt: null }] })
  const pending = detail(registry, 'pc1')
  assert.equal(pending.reportState, 'pending')
  assert.equal(pending.lastReportAt, previous.lastReportAt)
  assert.deepEqual(pending.versionTarget, { target: '2.0.0', state: 'below' })
  const silent = detail(registry, 'pc2')
  assert.equal(silent.reportState, 'pending')
  assert.equal(silent.lastReportAt, null)
  assert.deepEqual(silent.versionTarget, { target: null, state: 'unknown' })
  fleet.report(1, '2.0.0', 'linux', 2)
  const current = detail(registry, 'pc1')
  assert.equal(current.reportState, 'pending')
  assert.equal(current.lastReportAt, new Date(start + 901_000).toISOString())
  assert.deepEqual(current.versionTarget, { target: '2.0.0', state: 'met' })

  registry = fleet.open({ versionTargets })
  assert.equal(detail(registry, 'pc1').reportState, 'normal')
  assert.deepEqual(detail(registry, 'pc1').versionTarget, current.versionTarget)
  registry = fleet.open({ versionTargets: {} })
  const compatible = detail(registry, 'pc1')
  assert.equal(compatible.version, current.version)
  assert.equal(compatible.lastReportAt, current.lastReportAt)
  assert.equal(Object.hasOwn(compatible, 'versionTarget'), false)
  assert.equal(Object.hasOwn(page(registry).items[0], 'versionTarget'), false)
  assert.equal(Object.hasOwn(page(registry), 'versionCounts'), false)
  assert.throws(() => page(registry, { versionState: 'met' }), invalidQuery)
})
