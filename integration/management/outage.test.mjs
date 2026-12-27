import assert from 'node:assert/strict'
import { mkdtempSync, rmdirSync, unlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createRegistry } from './registry.mjs'

const cutoff = Date.parse('2026-12-27T00:00:00.000Z')
const now = cutoff + 901_000
const iso = time => new Date(time).toISOString()
const sites = [
  { id: 'seoul', label: '서울' },
  { id: 'busan', label: '부산' },
  { id: 'daejeon', label: '대전' },
]
const [seoul, busan, daejeon] = sites
const admin = { id: 'admin', label: 'Admin', issuer: 'issuer', subject: 'admin', role: 'admin', sites: [] }
const viewer = { ...admin, id: 'viewer', subject: 'viewer', role: 'viewer', sites: [seoul.id] }
const outages = [
  { site: seoul.id, lastConfirmedAt: iso(cutoff) },
  { site: busan.id, lastConfirmedAt: null },
]
const seoulOutage = { ...outages[0], site: seoul }
const busanOutage = { ...outages[1], site: busan }

function setup(t, deviceSites) {
  t.mock.timers.enable({ apis: ['Date'], now: cutoff - 901_000 })
  const directory = mkdtempSync(join(tmpdir(), 'rete-outage-'))
  const devices = deviceSites.map((site, index) => ({
    id: `pc${index + 1}`, name: `PC ${index + 1}`, site: site.id, generation: 1,
    fingerprint: (index + 1).toString(16).padStart(64, '0'),
  }))
  const config = {
    db: join(directory, 'fleet.sqlite'),
    organization: { id: 'org', label: 'Organization' },
    sites, devices, members: [admin, viewer],
  }
  let registry
  t.after(() => {
    registry?.close()
    try {
      unlinkSync(config.db)
    } catch (error) {
      if (error.code !== 'ENOENT') throw error
    }
    rmdirSync(directory)
  })
  return {
    open(overrides) {
      registry?.close()
      registry = undefined
      registry = createRegistry({ ...config, ...overrides })
      return registry
    },
    devices,
    at(time) {
      t.mock.timers.setTime(time)
    },
  }
}

function list(registry, member, query) {
  return registry.list(member, new URLSearchParams(query))
}

function report(registry, device, sequence, fields = {}) {
  const { id, generation, fingerprint } = device
  return registry.report(fingerprint, { id, generation, sequence, os: 'linux', version: '1.0.0', ...fields })
}

function assignGroup(registry, device) {
  const { id, editVersion } = registry.detail(admin, device.id).device
  assert.deepEqual(registry.assign(admin, {
    targets: [{ id, editVersion }], changes: { group: 'Support' },
  }), { updated: 1 })
  return registry.detail(admin, id).device.group.id
}

const ids = page => page.items.map(row => row.id)

test('outage freezes inclusive report boundaries and projects uncertainty alongside live sites', t => {
  const fixture = setup(t, [seoul, seoul, seoul, seoul, seoul, seoul, busan, daejeon, daejeon])
  let registry = fixture.open()
  for (const [index, age] of [901_000, 900_001, 900_000, 180_001, 180_000, 0, 0].entries()) {
    fixture.at(cutoff - age)
    assert.deepEqual(report(registry, fixture.devices[index], 1), { accepted: true })
  }
  fixture.at(now)
  assert.deepEqual(report(registry, fixture.devices[7], 1), { accepted: true })
  assert.deepEqual(list(registry, admin).collection, [])
  registry = fixture.open({ collectionOutages: outages })

  const page = list(registry, admin)
  assert.deepEqual(new Map(page.collection.map(outage => [outage.site.id, outage])),
    new Map([[seoul.id, seoulOutage], [busan.id, busanOutage]]))
  assert.equal(page.collection.length, 2)
  const states = ['long-unreported', 'long-unreported', 'delayed', 'delayed', 'normal', 'normal',
    'pending', 'normal', 'never-reported']
  assert.deepEqual(ids(page), fixture.devices.map(device => device.id))
  assert.equal(page.total, states.length)
  assert.deepEqual(page.items.map(row => row.reportState), states)
  assert.deepEqual(page.counts, { normal: 3, delayed: 2, 'long-unreported': 2, 'never-reported': 1, pending: 1 })
  assert.deepEqual(page.items.map(row => row.lastReportAt),
    [901_000, 900_001, 900_000, 180_001, 180_000, 0, 0, -901_000].map(age => iso(cutoff - age)).concat(null))
  for (const row of page.items) {
    const { device } = registry.detail(admin, row.id)
    assert.equal(device.reportState, row.reportState)
    assert.equal(device.lastReportAt, row.lastReportAt)
    assert.equal(device.version, row.version)
    assert.deepEqual(device.collectionOutage,
      [seoulOutage, busanOutage].find(outage => outage.site.id === row.site.id) ?? null)
  }
})

test('collection honors authorization, site and group before search, OS, status and pagination', t => {
  const fixture = setup(t, [seoul, seoul, busan, daejeon])
  fixture.at(now)
  const registry = fixture.open({ collectionOutages: outages })
  const seoulGroup = assignGroup(registry, fixture.devices[0])
  const busanGroup = assignGroup(registry, fixture.devices[2])
  assert.throws(() => list(registry, null), { status: 401, code: 'unauthenticated' })
  assert.throws(() => list(registry, { ...viewer, subject: 'other' }), { status: 403, code: 'no-membership' })
  assert.throws(() => registry.detail(viewer, 'pc3'), { status: 404, code: 'not-found' })
  assert.deepEqual(registry.me(viewer).scope.sites, [seoul])

  const first = list(registry, viewer, { limit: '1' })
  assert.deepEqual(first.collection, [seoulOutage])
  assert.equal(first.counts.pending, 2)
  assert.equal(first.total, 2)
  assert.deepEqual(ids(first), ['pc1'])
  assert.ok(first.nextCursor)
  const second = list(registry, viewer, { limit: '1', cursor: first.nextCursor })
  assert.deepEqual(second.collection, first.collection)
  assert.deepEqual(second.counts, first.counts)
  assert.deepEqual(ids(second), ['pc2'])
  assert.equal(second.nextCursor, null)

  assert.deepEqual(ids(list(registry, viewer, { q: 'PC 2', os: 'unknown', status: 'pending' })), ['pc2'])
  for (const query of [{ q: 'missing' }, { os: 'linux' }, { status: 'normal' }]) {
    const page = list(registry, viewer, query)
    assert.equal(page.total, 0)
    assert.deepEqual(page.items, [])
    assert.deepEqual(page.collection, first.collection)
  }
  assert.deepEqual(list(registry, admin, { site: busan.id }).collection, [busanOutage])
  assert.deepEqual(list(registry, admin, { site: daejeon.id }).collection, [])
  assert.deepEqual(list(registry, admin, { group: seoulGroup, q: 'missing' }).collection, [seoulOutage])
  assert.deepEqual(list(registry, admin, { group: busanGroup }).collection, [busanOutage])
  assert.deepEqual(list(registry, admin, { group: seoulGroup, site: busan.id }).collection, [])
  assert.deepEqual(list(registry, admin, { group: 'missing' }).collection, [])
  assert.deepEqual(list(registry, viewer, { group: busanGroup }).collection, [])
  assert.deepEqual(list(registry, viewer, { site: busan.id }).collection, [])
})

test('reports keep flowing during outage, recovery reclassifies, and transfers retain sequence only', t => {
  const fixture = setup(t, [seoul, seoul, seoul])
  const [reporting, stale, silent] = fixture.devices
  let registry = fixture.open()
  fixture.at(cutoff)
  assert.deepEqual(report(registry, reporting, 1), { accepted: true })
  assert.deepEqual(report(registry, stale, 1), { accepted: true })

  fixture.at(now)
  registry = fixture.open({ collectionOutages: outages })
  assert.deepEqual(list(registry, admin).items.map(row => row.reportState), ['normal', 'normal', 'pending'])
  assert.deepEqual(report(registry, reporting, 2, { os: 'windows', version: '2.0.0' }), { accepted: true })
  const pendingPage = list(registry, admin, { status: 'pending' })
  assert.deepEqual(ids(pendingPage), [reporting.id, silent.id])
  assert.equal(pendingPage.counts.pending, 2)
  const pending = registry.detail(admin, reporting.id).device
  assert.equal(pending.reportState, 'pending')
  assert.equal(pending.lastReportAt, iso(now))
  assert.equal(pending.os, 'windows')
  assert.equal(pending.version, '2.0.0')
  assert.deepEqual(pending.collectionOutage, seoulOutage)

  const beforeRestart = list(registry, admin, { limit: '1' })
  assert.ok(beforeRestart.nextCursor)
  registry = fixture.open()
  const recovered = list(registry, admin, { limit: '1' })
  assert.notEqual(recovered.scopeRevision, beforeRestart.scopeRevision)
  assert.throws(() => list(registry, admin, { limit: '1', cursor: beforeRestart.nextCursor }),
    { status: 400, code: 'cursor-expired' })
  assert.deepEqual(recovered.collection, [])
  assert.deepEqual(recovered.counts,
    { normal: 1, delayed: 0, 'long-unreported': 1, 'never-reported': 1, pending: 0 })
  const detail = registry.detail(admin, reporting.id).device
  assert.equal(detail.reportState, 'normal')
  assert.equal(detail.lastReportAt, iso(now))
  assert.equal(detail.version, '2.0.0')
  assert.equal(detail.collectionOutage, null)

  registry = fixture.open({ devices: [{ ...reporting, site: daejeon.id }, stale, silent] })
  assert.throws(() => registry.detail(viewer, reporting.id), { status: 404, code: 'not-found' })
  const [transferred] = list(registry, admin, { site: daejeon.id }).items
  const observation = ({ site, os, version, lastReportAt, reportState }) => ({ site, os, version, lastReportAt, reportState })
  const cleared = { site: daejeon, os: 'unknown', version: '미보고', lastReportAt: null, reportState: 'never-reported' }
  assert.deepEqual(observation(transferred), cleared)
  for (const sequence of [1, 2]) {
    assert.throws(() => report(registry, reporting, sequence), { status: 409, code: 'invalid-sequence' })
  }
  assert.deepEqual(observation(registry.detail(admin, reporting.id).device), cleared)

  fixture.at(now + 1)
  assert.deepEqual(report(registry, reporting, 3), { accepted: true })
  assert.deepEqual(observation(registry.detail(admin, reporting.id).device),
    { site: daejeon, os: 'linux', version: '1.0.0', lastReportAt: iso(now + 1), reportState: 'normal' })
})
