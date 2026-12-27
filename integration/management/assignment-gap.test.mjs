import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createRegistry } from './registry.mjs'

const admin = { id: 'admin', role: 'admin', label: 'Admin', issuer: 'issuer', subject: 'admin', sites: [] }
const viewer = { ...admin, id: 'viewer', role: 'viewer', subject: 'viewer', sites: ['s1'] }
const filled = { group: 'Support', owner: 'Operator', tags: ['managed'] }
const expired = { status: 400, code: 'cursor-expired' }
const ids = page => page.items.map(row => row.id)

function fleet(t, size, labIndex = -1) {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-12-27T00:00:00Z') })
  const directory = mkdtempSync(join(tmpdir(), 'rete-assignment-gap-'))
  const devices = Array.from({ length: size }, (_, index) => ({
    id: `pc${String(index + 1).padStart(2, '0')}`,
    name: index === labIndex ? 'Lab' : 'Desk',
    site: index === size - 1 ? 's2' : 's1',
    generation: 1,
    fingerprint: index.toString(16).padStart(64, '0'),
  }))
  const registry = createRegistry({
    db: join(directory, 'fleet.sqlite'),
    organization: { id: 'org', label: 'Organization' },
    sites: [{ id: 's1', label: 'Seoul' }, { id: 's2', label: 'Busan' }],
    members: [admin, viewer],
    devices,
    plannedAssets: [{ id: 'plan1', name: 'Desk planned', site: 's1' }],
    versionTargets: { linux: '2.0.0' },
  })
  t.after(() => {
    registry.close()
    rmSync(directory, { recursive: true, force: true })
  })
  return {
    list: (query, member = admin) => registry.list(member, new URLSearchParams(query)),
    detail: id => registry.detail(admin, id).device,
    assign(id, changes) {
      const { editVersion } = registry.detail(admin, id).device
      registry.assign(admin, { targets: [{ id, editVersion }], changes })
    },
    report(index, os = 'linux', version = '1.0.0') {
      const { id, generation, fingerprint } = devices[index]
      registry.report(fingerprint, {
        id, generation, sequence: 1, os, version,
        features: { profile: 'full', modules: { terminal: 'available' } },
      })
    },
    suspend(id) {
      const { reportControl: { revision } } = registry.detail(admin, id).device
      registry.controlReport(admin, id, { action: 'suspend', revision })
    },
  }
}

test('assignment gap selects each missing field and returns overlapping devices once', t => {
  const { assign, list } = fleet(t, 5)
  assign('pc01', { owner: filled.owner, tags: filled.tags })
  assign('pc02', { group: filled.group, tags: filled.tags })
  assign('pc03', { group: filled.group, owner: filled.owner })
  assign('pc04', filled)

  const baseline = list({ site: 's1' })
  assert.deepEqual(ids(baseline), ['pc01', 'pc02', 'pc03', 'pc04'])
  assert.equal(baseline.total, 4)
  assert.equal(baseline.planned, 1)
  assert.equal(Object.hasOwn(baseline, 'assignmentGap'), false)
  assert.deepEqual(ids(list({}, viewer)), ids(baseline))
  assert.throws(() => list({ assignmentGap: 'any' }, viewer), { status: 403, code: 'forbidden' })
  for (const query of ['assignmentGap=', 'assignmentGap=all', 'assignmentGap=any&assignmentGap=any']) {
    assert.throws(() => list(query), { status: 400, code: 'invalid-query' })
  }

  for (const [assignmentGap, expected] of [
    ['group', ['pc01', 'pc05']], ['owner', ['pc02', 'pc05']],
    ['tags', ['pc03', 'pc05']], ['any', ['pc01', 'pc02', 'pc03', 'pc05']],
  ]) {
    const page = list({ assignmentGap })
    assert.deepEqual(ids(page), expected)
    assert.equal(page.total, expected.length)
    assert.equal(page.assignmentGap, assignmentGap)
    assert.equal(page.planned, 0)
  }
  assert.deepEqual(ids(list({ site: 's2', assignmentGap: 'any' })), ['pc05'])
  assert.deepEqual(ids(list({ site: 's1', assignmentGap: 'any' })), ['pc01', 'pc02', 'pc03'])
})

test('assignment gap narrows the existing intersection before fleet counts', t => {
  const { assign, detail, list, report, suspend } = fleet(t, 8, 6)
  assign('pc01', { group: filled.group, tags: filled.tags })
  assign('pc02', filled)
  assign('pc04', { group: filled.group })
  assign('pc05', { group: filled.group })
  assign('pc07', { group: filled.group })
  assign('pc08', { group: filled.group })
  for (const index of [0, 1, 2, 6, 7]) report(index)
  report(3, 'windows')
  report(4, 'linux', '2.0.0')
  suspend('pc05')

  const group = detail('pc01').group.id
  const query = { site: 's1', group, q: ' desk ', os: 'linux', assignmentGap: 'any' }
  assert.deepEqual(ids(list(query)), ['pc01', 'pc05'])
  assert.equal(list({ ...query, assignmentGap: 'group' }).total, 0)

  const page = list({
    ...query, reportMode: 'accepting', feature: 'terminal', featureStatus: 'available',
    versionState: 'below', status: 'never-reported',
  })
  assert.deepEqual(page.reportModeCounts, { accepting: 1, suspended: 1 })
  assert.equal(page.featureCounts.available, 1)
  assert.deepEqual(page.versionCounts, { below: 1, met: 0, unknown: 0, unconfigured: 0 })
  assert.deepEqual(page.counts, { normal: 1, delayed: 0, 'long-unreported': 0, 'never-reported': 0, pending: 0 })
  assert.equal(page.total, 0)
})

test('assignment gap paginates 20+1 and expires a cursor after assignment changes', t => {
  const { assign, list } = fleet(t, 22)
  const query = { site: 's1', assignmentGap: 'any', limit: '20' }
  const first = list(query)
  assert.deepEqual(ids(first), Array.from({ length: 20 }, (_, index) => `pc${String(index + 1).padStart(2, '0')}`))
  assert.equal(first.total, 21)
  const cursor = first.nextCursor
  assert.ok(cursor)
  const last = list({ ...query, cursor })
  assert.deepEqual(ids(last), ['pc21'])
  assert.equal(last.total, 21)
  assert.equal(last.assignmentGap, 'any')
  assert.equal(last.nextCursor, null)

  assert.throws(() => list({ ...query, assignmentGap: 'owner', cursor }), expired)
  assert.throws(() => list({ site: query.site, limit: query.limit, cursor }), expired)
  assign('pc22', filled)
  assert.deepEqual(ids(list({ ...query, cursor })), ['pc21'])
  assign('pc21', filled)
  assert.throws(() => list({ ...query, cursor }), expired)
  const refreshed = list(query)
  assert.deepEqual(ids(refreshed), ids(first))
  assert.equal(refreshed.total, 20)
  assert.equal(refreshed.nextCursor, null)
})
