import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createRegistry } from './registry.mjs'

const now = Date.parse('2026-12-27T00:00:00.000Z')
const iso = time => new Date(time).toISOString()
const north = { id: 'north', label: '본사' }
const south = { id: 'south', label: '본사' }
const east = { id: 'east', label: '동부' }
const west = { id: 'west', label: '서부' }
const empty = { id: 'empty', label: '예정 사업장' }
const admin = { id: 'admin', label: 'Admin', issuer: 'issuer', subject: 'admin', role: 'admin', sites: [] }
const viewer = { ...admin, id: 'viewer', subject: 'viewer', role: 'viewer', sites: [north.id] }
const cursorExpired = { status: 400, code: 'cursor-expired' }
const fingerprint = number => number.toString(16).padStart(64, '0')

function setup(t, deviceSites) {
  t.mock.timers.enable({ apis: ['Date'], now: now - 1_000_000 })
  const directory = mkdtempSync(join(tmpdir(), 'rete-site-diagnostics-'))
  const devices = deviceSites.map((site, index) => ({
    id: `pc${index + 1}`, name: `Desk ${index + 1}`, site: site.id, generation: 1,
    fingerprint: fingerprint(index + 1),
  }))
  const config = {
    db: join(directory, 'fleet.sqlite'),
    organization: { id: 'org', label: 'Organization' },
    sites: [west, south, north, east, empty],
    devices, members: [admin, viewer],
    plannedAssets: [{ id: 'planned', name: 'Desk planned', site: empty.id }],
    versionTargets: { linux: '2.0.0', windows: '2.0.0' },
  }
  let registry
  t.after(() => {
    try {
      registry?.close()
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })
  return {
    devices,
    open(overrides) {
      registry?.close()
      registry = undefined
      registry = createRegistry({ ...config, ...overrides })
      return registry
    },
    at(time) {
      t.mock.timers.setTime(time)
    },
  }
}

function list(registry, query, member = admin) {
  return registry.list(member, new URLSearchParams(query))
}

function report(registry, device, sequence = 1, fields = {}) {
  const { id, generation, fingerprint } = device
  return registry.report(fingerprint, { id, generation, sequence, os: 'linux', version: '1.0.0', ...fields })
}

function assignGroup(registry, devices, label) {
  const targets = devices.map(({ id }) => ({ id, editVersion: registry.detail(admin, id).device.editVersion }))
  assert.deepEqual(registry.assign(admin, { targets, changes: { group: label } }), { updated: targets.length })
  return registry.detail(admin, devices[0].id).device.group.id
}

function outage(site, registered, lastConfirmedAt) {
  return {
    site, registered, delayed: null, longUnreported: null, neverReported: null,
    affected: registered, cause: 'collection-outage', lastConfirmedAt,
  }
}

function delay(site, registered, delayed, longUnreported, neverReported) {
  return {
    site, registered, delayed, longUnreported, neverReported,
    affected: delayed + longUnreported + neverReported, cause: 'report-delay', lastConfirmedAt: null,
  }
}

test('one declared outage covers 20 installations, excludes individual counts, and recovers from actual reports', t => {
  const fleet = setup(t, Array(20).fill(north))
  const lastConfirmedAt = iso(now - 300_000)
  const declarations = [{ site: north.id, lastConfirmedAt }, { site: empty.id, lastConfirmedAt: null }]
  let registry = fleet.open()
  for (const [index, age] of [1_000_000, 600_000, 300_000].entries()) {
    fleet.at(now - age)
    assert.deepEqual(report(registry, fleet.devices[index]), { accepted: true })
  }

  registry = fleet.open({ collectionOutages: declarations })
  fleet.at(now)
  assert.deepEqual(report(registry, fleet.devices[3]), { accepted: true })
  const page = list(registry)
  assert.equal(page.total, 20)
  assert.equal(page.planned, 1)
  assert.deepEqual(page.counts, {
    normal: 1, delayed: 2, 'long-unreported': 0, 'never-reported': 0, pending: 17,
  })
  assert.deepEqual(page.siteDiagnostics, [outage(north, 20, lastConfirmedAt)])

  const none = list(registry, { q: 'missing' })
  assert.equal(none.total, 0)
  assert.deepEqual(none.siteDiagnostics, [])
  assert.deepEqual(none.collection, [
    { site: north, lastConfirmedAt }, { site: empty, lastConfirmedAt: null },
  ])
  const planned = list(registry, { q: 'Desk planned' })
  assert.equal(planned.planned, 1)
  assert.deepEqual(planned.siteDiagnostics, [])

  registry = fleet.open()
  assert.deepEqual(list(registry).collection, [])
  assert.deepEqual(list(registry).siteDiagnostics, [delay(north, 20, 2, 1, 16)])
})

test('diagnostics respect scope and all device filters except report status and pagination', t => {
  const fleet = setup(t, [north, north, north, north, north, south, east, west, west, west, west])
  const registry = fleet.open({
    collectionOutages: [{ site: east.id, lastConfirmedAt: null }],
  })
  const [first, second, third, fourth, fifth] = fleet.devices
  for (const [device, fields] of [
    [first, {}], [second, { version: '2.0.0' }], [third, { os: 'windows' }],
  ]) {
    assert.deepEqual(report(registry, device, 1, fields), { accepted: true })
  }
  const group = assignGroup(registry, [first, second, third, fourth], 'Support')
  const otherGroup = assignGroup(registry, [fifth], 'Operations')
  assert.notEqual(otherGroup, group)

  fleet.at(now)
  assert.deepEqual(report(registry, fourth), { accepted: true })
  const northDiagnostic = delay(north, 5, 0, 3, 1)
  assert.deepEqual(list(registry).siteDiagnostics, [
    outage(east, 1, null), northDiagnostic, delay(west, 4, 0, 0, 4), delay(south, 1, 0, 0, 1),
  ])
  assert.deepEqual(list(registry, {}, viewer).siteDiagnostics, [northDiagnostic])
  assert.deepEqual(list(registry, { site: south.id }, viewer).siteDiagnostics, [])
  assert.deepEqual(list(registry, { site: east.id }, viewer).collection, [])
  assert.throws(() => list(registry, {}, null), { status: 401, code: 'unauthenticated' })
  assert.throws(() => list(registry, {}, { ...viewer, subject: 'unknown' }), { status: 403, code: 'no-membership' })

  const cases = [
    [{ site: south.id }, [delay(south, 1, 0, 0, 1)]],
    [{ group }, [delay(north, 4, 0, 3, 0)]],
    [{ q: fourth.name }, []],
    [{ q: first.name, site: north.id }, [delay(north, 1, 0, 1, 0)]],
    [{ os: 'windows' }, [delay(north, 1, 0, 1, 0)]],
    [{ versionState: 'met' }, [delay(north, 1, 0, 1, 0)]],
    [{ site: north.id, group, q: 'Desk', os: 'linux', versionState: 'below' }, [delay(north, 2, 0, 1, 0)]],
  ]
  for (const [query, expected] of cases) {
    assert.deepEqual(list(registry, query).siteDiagnostics, expected, JSON.stringify(query))
  }
  const normal = list(registry, { status: 'normal', limit: '1', sort: 'version', direction: 'desc' })
  assert.deepEqual(normal.items.map(row => row.id), [fourth.id])
  assert.deepEqual(normal.siteDiagnostics, list(registry).siteDiagnostics)
  const noPending = list(registry, { site: north.id, status: 'pending' })
  assert.equal(noPending.total, 0)
  assert.deepEqual(noPending.siteDiagnostics, [northDiagnostic])
})

test('report boundaries are inclusive and a cursor preserves asOf through its expiry boundary', t => {
  const fleet = setup(t, Array(7).fill(north))
  const registry = fleet.open()
  for (const [index, age] of [900_001, 900_000, 899_999, 180_001, 180_000, 179_999].entries()) {
    fleet.at(now - age)
    assert.deepEqual(report(registry, fleet.devices[index]), { accepted: true })
  }
  fleet.at(now)
  const full = list(registry)
  assert.deepEqual(full.items.map(row => row.reportState), [
    'long-unreported', 'delayed', 'delayed', 'delayed', 'normal', 'normal', 'never-reported',
  ])
  const expected = [delay(north, 7, 3, 1, 1)]
  assert.deepEqual(full.siteDiagnostics, expected)

  const query = { site: north.id, os: 'linux', versionState: 'below', status: 'delayed', limit: '1' }
  const first = list(registry, query)
  assert.equal(first.total, 3)
  assert.deepEqual(first.items.map(row => row.id), ['pc2'])
  assert.deepEqual(first.siteDiagnostics, [delay(north, 6, 3, 1, 0)])
  assert.ok(first.nextCursor)
  const next = { ...query, cursor: first.nextCursor }

  fleet.at(now + 300_000)
  const second = list(registry, next)
  assert.equal(second.asOf, iso(now))
  assert.deepEqual(second.items.map(row => row.id), ['pc3'])
  assert.deepEqual(second.siteDiagnostics, first.siteDiagnostics)
  assert.throws(() => list(registry, { ...next, status: 'normal' }), cursorExpired)
  assert.throws(() => list(registry, next, viewer), cursorExpired)
  fleet.at(now + 300_001)
  assert.throws(() => list(registry, next), cursorExpired)
  const restarted = list(registry, query)
  assert.equal(restarted.asOf, iso(now + 300_001))
  assert.deepEqual(restarted.items.map(row => row.id), ['pc4'])
  assert.deepEqual(restarted.siteDiagnostics, [delay(north, 6, 3, 3, 0)])
  assert.ok(restarted.nextCursor)
  assert.deepEqual(report(registry, fleet.devices[3], 2), { accepted: true })
  assert.throws(() => list(registry, { ...query, cursor: restarted.nextCursor }), cursorExpired)
})

test('retired installations and superseded observations do not enter diagnostics', t => {
  const fleet = setup(t, [north, south])
  const [retired, original] = fleet.devices
  let registry = fleet.open()
  assert.deepEqual(report(registry, retired), { accepted: true })
  assert.deepEqual(report(registry, original), { accepted: true })
  fleet.at(now)
  const first = list(registry, { limit: '1' })
  assert.deepEqual(first.siteDiagnostics, [delay(north, 1, 0, 1, 0), delay(south, 1, 0, 1, 0)])
  assert.ok(first.nextCursor)

  const replacement = { ...original, generation: 2, fingerprint: fingerprint(3) }
  registry = fleet.open({ devices: [replacement] })
  assert.throws(() => list(registry, { limit: '1', cursor: first.nextCursor }), cursorExpired)
  assert.throws(() => report(registry, retired, 2), { status: 403, code: 'forbidden' })
  assert.throws(() => report(registry, original, 2), { status: 403, code: 'forbidden' })
  assert.deepEqual(list(registry).siteDiagnostics, [delay(south, 1, 0, 0, 1)])
  assert.deepEqual(report(registry, replacement), { accepted: true })
  assert.deepEqual(list(registry).siteDiagnostics, [])
})

test('suspended installations are excluded from delay and outage diagnostics', t => {
  const fleet = setup(t, [north, north])
  const change = (registry, { id }, action) => {
    const { revision } = registry.detail(admin, id).device.reportControl
    registry.controlReport(admin, id, { action, revision })
  }
  let registry = fleet.open()
  fleet.at(now)
  const [first, second] = fleet.devices
  const before = list(registry)
  assert.deepEqual(before.siteDiagnostics, [delay(north, 2, 0, 0, 2)])
  change(registry, first, 'suspend')
  for (const member of [admin, viewer]) {
    const page = list(registry, {}, member)
    assert.equal(page.total, before.total)
    assert.deepEqual(page.counts, before.counts)
    assert.deepEqual(page.siteDiagnostics, [delay(north, 1, 0, 0, 1)])
  }

  registry = fleet.open({ collectionOutages: [{ site: north.id, lastConfirmedAt: null }] })
  assert.deepEqual(list(registry).siteDiagnostics, [outage(north, 1, null)])
  change(registry, second, 'suspend')
  const allSuspended = list(registry)
  assert.deepEqual(allSuspended.siteDiagnostics, [])
  assert.deepEqual(allSuspended.collection, [{ site: north, lastConfirmedAt: null }])
  change(registry, first, 'resume')
  assert.deepEqual(list(registry).siteDiagnostics, [outage(north, 1, null)])
})
