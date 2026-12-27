import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { createRegistry } from './registry.mjs'
import { validFeatureQuery } from './registry/features.mjs'

const north = { id: 'north', label: 'North' }
const south = { id: 'south', label: 'South' }
const admin = { id: 'admin', issuer: 'issuer', subject: 'admin', role: 'admin', label: 'Admin', sites: [] }
const viewer = { ...admin, id: 'viewer', subject: 'viewer', role: 'viewer', sites: [north.id] }
const device = (number, site = north.id) => ({
  id: `pc${number}`, name: `Desk ${number}`, site, generation: 1,
  fingerprint: number.toString(16).padStart(64, '0'),
})
const count = (overrides = {}) => ({
  available: 0, 'not-included': 0, 'policy-blocked': 0, 'permission-required': 0,
  'not-applicable': 0, unknown: 0, ...overrides,
})
const invalid = { status: 400, code: 'invalid-query' }
const expired = { status: 400, code: 'cursor-expired' }

function fixture(t, devices = [device(1), device(2)]) {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-12-27T00:00:00Z') })
  const directory = mkdtempSync(join(tmpdir(), 'rete-feature-filter-'))
  const db = join(directory, 'fleet.sqlite')
  const config = {
    db, devices, sites: [north, south], members: [admin, viewer],
    organization: { id: 'org', label: 'Organization' },
    plannedAssets: [{ id: 'planned', name: 'Desk planned', site: north.id }],
    versionTargets: { linux: '2.0.0' },
  }
  let registry = createRegistry(config)
  t.after(() => {
    registry?.close()
    rmSync(directory, { recursive: true, force: true })
  })
  return {
    list: (query, member = admin) => registry.list(member, new URLSearchParams(query)),
    get registry() { return registry },
    openSecond(devices) {
      return createRegistry({ ...config, devices })
    },
    reopen(overrides) {
      registry.close()
      registry = null
      registry = createRegistry({ ...config, ...overrides })
    },
    sql(statement) {
      const connection = new DatabaseSync(db)
      try {
        connection.exec(statement)
      } finally {
        connection.close()
      }
    },
  }
}

function report(registry, { id, generation, fingerprint }, fields = {}) {
  return registry.report(fingerprint, { id, generation, sequence: 1, os: 'linux', version: '1.0.0', ...fields })
}

test('strict feature query validation and ordinary list shape', t => {
  const { list } = fixture(t)
  assert.equal(validFeatureQuery(null, null), true)
  assert.equal(validFeatureQuery('core.host', 'not-applicable'), true)
  for (const query of [
    'featureStatus=unknown', 'feature=', 'feature=other', 'feature=terminal&featureStatus=',
    'feature=terminal&featureStatus=not-applicable', 'feature=core.host&featureStatus=other',
    'feature=terminal&feature=terminal', 'feature=core.host&featureStatus=unknown&featureStatus=available',
  ]) assert.throws(() => list(query), invalid)

  const page = list()
  assert.equal(page.featureFilters, true)
  assert.equal(page.planned, 1)
  assert.equal(Object.hasOwn(page, 'featureCounts'), false)
  assert.equal(Object.hasOwn(page.items[0], 'featureReport'), false)
})

test('selected module projection and counts compose with fleet filters and scope', t => {
  const devices = [device(1), device(2), device(3), device(4, south.id), device(5), device(6)]
  const [first, legacy, omitted, outside, never, windows] = devices
  const { list, registry } = fixture(t, devices)
  const features = { profile: 'controller', modules: {
    terminal: 'policy-blocked', 'clipboard.text-image': 'available', 'core.host': 'not-applicable',
  } }
  report(registry, first, { features })
  report(registry, legacy, { version: '2.0.0' })
  report(registry, omitted, { features: { profile: 'full', modules: { terminal: 'available' } } })
  report(registry, outside, { features })
  report(registry, windows, { os: 'windows', features })
  const targets = [first, legacy, omitted, never, windows].map(({ id }) => ({
    id, editVersion: registry.detail(admin, id).device.editVersion,
  }))
  registry.assign(admin, { targets, changes: { group: 'Support' } })
  const group = registry.detail(admin, first.id).device.group.id

  const feature = 'clipboard.text-image'
  const page = list({ feature }, viewer)
  assert.deepEqual(page.featureCounts, count({ available: 2, unknown: 3 }))
  assert.deepEqual(page.items.map(row => row.featureReport), [ 'available', 'unknown', 'unknown', 'unknown', 'available' ]
    .map(status => ({ id: feature, status })))
  assert.equal(page.planned, 0)
  for (const field of ['features', 'profile', 'capabilities', 'binding', 'sequence']) {
    assert.equal(Object.hasOwn(page.items[0], field), false)
  }
  assert.equal(Object.hasOwn(registry.detail(admin, first.id).device, 'featureReport'), false)
  assert.deepEqual(list({ feature, site: south.id }, viewer).featureCounts, count())

  const filtered = list({
    feature, featureStatus: 'unknown', site: north.id, group, q: 'desk', os: 'linux',
    versionState: 'met', status: 'never-reported', limit: '1',
  }, viewer)
  assert.deepEqual(filtered.featureCounts, count({ available: 1, unknown: 2 }))
  assert.deepEqual(filtered.versionCounts, { below: 1, met: 1, unknown: 0, unconfigured: 0 })
  assert.equal(filtered.counts.normal, 1)
  assert.equal(filtered.total, 0)
  assert.deepEqual(list({ feature, featureStatus: 'unknown' }, viewer).siteDiagnostics.map(
    ({ registered, affected }) => ({ registered, affected }),
  ), [{ registered: 3, affected: 1 }])
  assert.deepEqual(list({ feature: 'core.host', featureStatus: 'not-applicable' }, viewer).items.map(row => row.id),
    [first.id, windows.id])
})

test('cursor binds feature conditions and selected status across the full scoped result', t => {
  const fleet = fixture(t)
  report(fleet.registry, device(2), { features: { profile: 'full', modules: { terminal: 'available' } } })
  const query = { feature: 'terminal', featureStatus: 'unknown', limit: '1' }
  const unfiltered = { feature: query.feature, limit: query.limit }
  const cursor = fleet.list(unfiltered).nextCursor
  assert.ok(cursor)
  assert.deepEqual(fleet.list({ ...unfiltered, cursor }).items.map(row => row.id), ['pc2'])
  assert.throws(() => fleet.list({ ...query, cursor }), expired)
  assert.throws(() => fleet.list({ ...unfiltered, feature: 'core.host', cursor }), expired)

  fleet.sql(`UPDATE report_features SET features = json_set(features, '$.modules."core.host"', 'available')`)
  assert.equal(fleet.list({ ...unfiltered, cursor }).items[0].featureReport.status, 'available')
  fleet.sql(`UPDATE report_features SET features = json_set(features, '$.modules.terminal', 'policy-blocked')`)
  assert.throws(() => fleet.list({ ...unfiltered, cursor }), expired)
})

for (const site of [south.id, north.id]) {
  const change = site === south.id ? 'same-generation site move' : 'same-site replacement'
  test(`obsolete registry excludes device after ${change}`, t => {
    const first = device(1)
    const unchanged = device(2)
    const fleet = fixture(t, [first, unchanged])
    const query = { feature: 'terminal' }
    report(fleet.registry, first, { features: { profile: 'full', modules: { terminal: 'available' } } })
    assert.deepEqual(fleet.list(query, viewer).featureCounts, count({ available: 1, unknown: 1 }))

    const replacement = site === south.id
      ? { ...first, site }
      : { ...first, generation: 2, fingerprint: 'f'.repeat(64) }
    const second = fleet.openSecond([replacement, unchanged])
    try {
      report(second, replacement, {
        sequence: 2, os: 'windows', version: '3.0.0',
        features: { profile: 'full', modules: { terminal: 'policy-blocked' } },
      })
      const { editVersion } = second.detail(admin, first.id).device
      second.assign(admin, {
        targets: [{ id: first.id, editVersion }],
        changes: { alias: 'New desk', group: 'New team' },
      })
      assert.equal(second.detail(admin, first.id).device.alias, 'New desk')
      assert.deepEqual(second.me(admin).scope.groups.map(group => group.label), ['New team'])
      const blocked = { ...query, featureStatus: 'policy-blocked' }
      assert.equal(second.list(admin, new URLSearchParams(blocked)).total, 1)
      for (const member of [viewer, admin]) {
        assert.deepEqual(fleet.list({}, member).items.map(row => row.id), [unchanged.id])
        assert.deepEqual(fleet.registry.me(member).scope.groups, [])
        assert.throws(() => fleet.registry.detail(member, first.id), { status: 404, code: 'not-found' })
        const page = fleet.list(query, member)
        assert.deepEqual(page.items.map(row => row.id), [unchanged.id])
        assert.deepEqual(page.featureCounts, count({ unknown: 1 }))
        assert.equal(fleet.list(blocked, member).total, 0)
      }
    } finally {
      second.close()
    }
  })
}

test('stale sequence and re-registration never reuse an earlier feature report', t => {
  const first = device(1)
  const fleet = fixture(t, [first])
  const query = { feature: 'terminal' }
  const features = { profile: 'full', modules: { terminal: 'available' } }
  report(fleet.registry, first, { features })
  assert.deepEqual(fleet.list(query).featureCounts, count({ available: 1 }))
  fleet.sql("UPDATE installation SET sequence = 2 WHERE id = 'pc1'")
  assert.deepEqual(fleet.list(query).featureCounts, count({ unknown: 1 }))
  report(fleet.registry, first, { sequence: 3, features })

  const replacement = { ...first, generation: 2, fingerprint: 'f'.repeat(64) }
  fleet.reopen({ devices: [replacement], collectionOutages: [{ site: north.id, lastConfirmedAt: null }] })
  assert.deepEqual(fleet.list(query).featureCounts, count({ unknown: 1 }))
  report(fleet.registry, replacement, { features })
  const [item] = fleet.list(query).items
  assert.equal(item.reportState, 'pending')
  assert.equal(item.featureReport.status, 'available')
  report(fleet.registry, replacement, { sequence: 2 })
  assert.deepEqual(fleet.list(query).featureCounts, count({ unknown: 1 }))
})
