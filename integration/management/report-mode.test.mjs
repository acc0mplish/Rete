import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createRegistry } from './registry.mjs'

const admin = { id: 'admin', label: 'Admin', role: 'admin', issuer: 'https://localhost:9445', subject: 'a', sites: ['s1'] }
const viewer = { ...admin, id: 'viewer', label: 'Viewer', role: 'viewer', subject: 'v' }

function fleet(t) {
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
    versionTargets: { linux: '2.0.0' },
  })
  t.after(() => {
    registry.close()
    rmSync(directory, { recursive: true, force: true })
  })
  for (const [index, version] of [[0, '1.0.0'], [1, '2.0.0']]) {
    const { id, generation, fingerprint } = devices[index]
    registry.report(fingerprint, { id, generation, sequence: 1, os: 'linux', version })
  }
  return {
    registry,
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
