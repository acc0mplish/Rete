import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createRegistry } from './registry.mjs'

const admin = { id: 'admin', label: 'Admin', role: 'admin', issuer: 'https://localhost:9445', subject: 'a', sites: ['s1'] }
const viewer = { ...admin, id: 'viewer', label: 'Viewer', role: 'viewer', subject: 'v' }

function fleet(t, collectionOutages = []) {
  const directory = mkdtempSync(join(tmpdir(), 'rete-report-mode-'))
  const devices = ['pc1', 'pc2', 'pc3', 'pc4', 'pc5'].map((id, index) => ({
    id, name: index === 4 ? 'Remote' : 'Office', site: index === 4 ? 's2' : 's1',
    generation: 1, fingerprint: index.toString().repeat(64),
  }))
  const registry = createRegistry({
    db: join(directory, 'fleet.sqlite'),
    organization: { id: 'org', label: 'Organization' },
    sites: [{ id: 's1', label: 'Seoul' }, { id: 's2', label: 'Busan' }],
    members: [admin, viewer],
    devices,
    plannedAssets: [{ id: 'plan1', name: 'Office', site: 's1' }],
    collectionOutages,
    versionTargets: { linux: '2.0.0' },
  })
  t.after(() => {
    registry.close()
    rmSync(directory, { recursive: true, force: true })
  })
  function report(index, version) {
    const { id, generation, fingerprint } = devices[index]
    registry.report(fingerprint, { id, generation, sequence: 1, os: 'linux', version })
  }
  report(0, '1.0.0')
  report(1, '2.0.0')
  return {
    registry,
    report,
    list: (params = {}, member = viewer) => registry.list(member, new URLSearchParams(params)),
    control(id, action = 'suspend') {
      const { device } = registry.detail(admin, id)
      registry.controlReport(admin, id, { action, revision: device.reportControl.revision })
    },
  }
}

test('report mode counts cover the authorized base scope on every page', t => {
  const { control, list } = fleet(t)
  control('pc1')
  control('pc5')
  const first = list({ limit: '1' })
  assert.deepEqual(first.reportModeCounts, { accepting: 3, suspended: 1 })
  assert.equal(first.total, 4)
  assert.equal(first.planned, 1)
  assert.equal(first.items[0].reportSuspended, true)
  assert.equal(first.items[0].reportState, 'normal')
  const next = list({ limit: '1', cursor: first.nextCursor })
  assert.deepEqual(next.reportModeCounts, first.reportModeCounts)
  assert.equal(next.items[0].id, 'pc2')
  assert.equal(Object.hasOwn(next.items[0], 'reportSuspended'), false)
  assert.deepEqual(list({}, admin).reportModeCounts, { accepting: 3, suspended: 2 })
  assert.deepEqual(list({ site: 's2', reportMode: 'suspended' }).reportModeCounts, { accepting: 0, suspended: 0 })
  assert.equal(list({ reportMode: 'accepting' }).planned, 0)
  const suspended = list({ reportMode: 'suspended' })
  assert.equal(suspended.planned, 0)
  assert.deepEqual(suspended.reportModeCounts, first.reportModeCounts)
  assert.deepEqual(suspended.items.map(row => row.id), ['pc1'])
})

test('report mode counts precede feature, version and report state conditions', t => {
  const { control, list, registry } = fleet(t)
  control('pc1')
  control('pc3')
  const targets = ['pc1', 'pc2', 'pc3'].map(id => ({
    id, editVersion: registry.detail(admin, id).device.editVersion,
  }))
  registry.assign(admin, { targets, changes: { group: 'Support' } })
  const group = registry.detail(admin, 'pc1').device.group.id
  const query = { q: ' support ', group, site: 's1', feature: 'terminal', reportMode: 'suspended' }
  const page = list(query)
  assert.deepEqual(page.reportModeCounts, { accepting: 1, suspended: 2 })
  assert.equal(page.featureCounts.unknown, 2)
  assert.equal(page.versionCounts.below, 1)
  assert.equal(page.versionCounts.unknown, 1)
  assert.deepEqual(page.items.map(row => row.id), ['pc1', 'pc3'])

  const filtered = list({ ...query, os: 'linux', featureStatus: 'unknown', versionState: 'below', status: 'delayed' })
  assert.deepEqual(filtered.reportModeCounts, { accepting: 1, suspended: 1 })
  assert.equal(filtered.featureCounts.unknown, 1)
  assert.equal(filtered.versionCounts.below, 1)
  assert.equal(filtered.counts.normal, 1)
  assert.equal(filtered.total, 0)
})

test('report mode binds cursors to the requested mode and every row in the base scope', t => {
  const { control, list } = fleet(t)
  control('pc1')
  control('pc2')
  const params = { reportMode: 'suspended', limit: '1' }
  const { nextCursor: cursor } = list(params)
  assert.ok(cursor)
  const expired = { status: 400, code: 'cursor-expired' }
  assert.throws(() => list({ ...params, reportMode: 'accepting', cursor }), expired)
  assert.throws(() => list({ limit: '1', cursor }), expired)

  control('pc5')
  assert.deepEqual(list({ ...params, cursor }).items.map(row => row.id), ['pc2'])
  control('pc3')
  assert.throws(() => list({ ...params, cursor }), expired)

  const filtered = { ...params, status: 'never-reported' }
  control('pc4')
  const { nextCursor: filteredCursor } = list(filtered)
  assert.ok(filteredCursor)
  control('pc1', 'resume')
  assert.throws(() => list({ ...filtered, cursor: filteredCursor }), expired)
})

test('registry rejects empty, duplicate and unrecognized report modes', t => {
  const { list } = fleet(t)
  for (const query of ['reportMode=', 'reportMode=Suspended', 'reportMode=accepting&reportMode=accepting']) {
    assert.throws(() => list(query), { status: 400, code: 'invalid-query' })
  }
})

test('receipt counts cover all matching registered devices on every authorized page', t => {
  const { control, list } = fleet(t)
  control('pc1')
  control('pc3')
  control('pc5')
  const query = { q: ' office ', limit: '1' }
  const expected = { waiting: 1, suspendedEmpty: 1, received: 1, suspendedReceived: 1 }
  let page = list(query)
  for (const id of ['pc1', 'pc2', 'pc3', 'pc4']) {
    assert.equal(page.total, 4)
    assert.equal(page.planned, 1)
    assert.deepEqual(page.receiptCounts, expected)
    assert.deepEqual(page.items.map(row => row.id), [id])
    if (id !== 'pc4') {
      assert.ok(page.nextCursor)
      page = list({ ...query, cursor: page.nextCursor })
    }
  }
  assert.equal(page.nextCursor, null)
  assert.deepEqual(list().receiptCounts, expected)
  assert.deepEqual(list({}, admin).receiptCounts, { ...expected, suspendedEmpty: 2 })
})

test('receipt counts follow status, report mode, version source and search filters', t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 0, 1) })
  const { control, list } = fleet(t)
  control('pc1')
  control('pc3')
  const cases = [
    [{ status: 'never-reported' }, ['pc3', 'pc4'], { waiting: 1, suspendedEmpty: 1 }],
    [{ status: 'normal' }, ['pc1', 'pc2'], { received: 1, suspendedReceived: 1 }],
    [{ reportMode: 'suspended' }, ['pc1', 'pc3'], { suspendedEmpty: 1, suspendedReceived: 1 }],
    [{ versionSource: 'other' }, ['pc1', 'pc2'], { received: 1, suspendedReceived: 1 }],
    [{ versionSource: 'unreported', reportMode: 'accepting' }, ['pc4'], { waiting: 1 }],
    [{ versionSource: 'unreported', reportMode: 'suspended', q: ' PC3 ' }, ['pc3'], { suspendedEmpty: 1 }],
    [{ versionSource: 'unreported', reportMode: 'suspended', q: 'pc4' }, [], {}],
    [{ q: 'plan1' }, [], {}],
  ]
  for (const [query, ids, counts] of cases) {
    const page = list(query)
    assert.equal(page.total, ids.length)
    assert.deepEqual(page.items.map(row => row.id), ids)
    assert.deepEqual(page.receiptCounts, {
      waiting: 0, suspendedEmpty: 0, received: 0, suspendedReceived: 0, ...counts,
    })
  }

  const reported = { waiting: 0, suspendedEmpty: 0, received: 1, suspendedReceived: 1 }
  t.mock.timers.tick(180_001)
  assert.deepEqual(list({ status: 'delayed', limit: '1' }).receiptCounts, reported)
  t.mock.timers.tick(720_000)
  assert.deepEqual(list({ status: 'long-unreported', limit: '1' }).receiptCounts, reported)
})

test('pending status during an outage includes both receipt histories', t => {
  const { control, list } = fleet(t, [{ site: 's1', lastConfirmedAt: null }])
  control('pc1')
  control('pc3')
  const page = list({ status: 'pending', limit: '1' })
  assert.deepEqual(page.collection.map(outage => outage.site.id), ['s1'])
  assert.equal(page.total, 4)
  assert.deepEqual(page.receiptCounts, { waiting: 1, suspendedEmpty: 1, received: 1, suspendedReceived: 1 })
})

test('first accepted report moves a device from waiting to received', t => {
  const { list, report } = fleet(t)
  const query = { q: 'pc4' }
  assert.deepEqual(list(query).receiptCounts, { waiting: 1, suspendedEmpty: 0, received: 0, suspendedReceived: 0 })

  report(3, '2.0.0')

  assert.deepEqual(list(query).receiptCounts, { waiting: 0, suspendedEmpty: 0, received: 1, suspendedReceived: 0 })
  const unreported = list({ ...query, versionSource: 'unreported' })
  assert.equal(unreported.total, 0)
  assert.deepEqual(unreported.receiptCounts, { waiting: 0, suspendedEmpty: 0, received: 0, suspendedReceived: 0 })
})
