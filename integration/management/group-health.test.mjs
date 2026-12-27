import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { createRegistry } from './registry.mjs'

const admin = { id: 'admin', issuer: 'issuer', subject: 'admin', role: 'admin', label: 'Admin', sites: [] }
const viewer = { ...admin, id: 'viewer', subject: 'viewer', role: 'viewer', sites: ['a'] }
const asOf = '2026-01-01T00:20:00.000Z'
const notFound = { status: 404, code: 'not-found' }

function fixture(t, deviceSites, options = {}) {
  t.mock.timers.enable({ apis: ['Date'], now: new Date(asOf) })
  const directory = mkdtempSync(join(tmpdir(), 'rete-group-health-'))
  t.after(() => rmSync(directory, { force: true, recursive: true }))
  const db = join(directory, 'fleet.sqlite')
  const devices = deviceSites.map((site, index) => ({
    id: `pc${index + 1}`, name: 'Private device name', site, generation: 1,
    fingerprint: index.toString(16).padStart(64, '0'),
  }))
  function open(configuredDevices = devices) {
    const registry = createRegistry({
      db, devices: configuredDevices, members: [admin, viewer],
      organization: { id: 'org', label: 'Organization' },
      sites: ['a', 'b', 'empty'].map(id => ({ id, label: id })),
      ...options,
    })
    t.after(() => registry.close())
    return registry
  }
  const registry = open()
  function report(index, age, os = 'linux', version = '1.0.0') {
    const { id, generation, fingerprint } = devices[index]
    registry.report(fingerprint, { id, generation, sequence: 1, os, version })
    const writer = new DatabaseSync(db)
    try {
      const receivedAt = new Date(Date.parse(asOf) - age).toISOString()
      writer.prepare('UPDATE installation SET received_at = ? WHERE id = ?').run(receivedAt, id)
    } finally {
      writer.close()
    }
  }
  const detail = id => registry.detail(admin, id).device
  function assign(id, group) {
    registry.assign(admin, { targets: [{ id, editVersion: detail(id).editVersion }], changes: { group } })
    return detail(id).group.id
  }
  return { devices, open, registry, report, detail, assign }
}

function query(site, group) {
  return new URLSearchParams(group === undefined ? { site } : { site, group })
}

function expected(registry, siteId, groupId, unassigned, reportCounts = {}, versionCounts = {}) {
  const reports = {
    suspended: 0, outage: 0, pending: 0, never: 0, delayed: 0, longUnreported: 0, normal: 0,
    ...reportCounts,
  }
  return {
    scopeRevision: registry.me(admin).scopeRevision, asOf, siteId, groupId,
    total: Object.values(reports).reduce((sum, count) => sum + count, 0),
    unassigned, reports, versions: { below: 0, met: 0, unknown: 0, unconfigured: 0, ...versionCounts },
  }
}

test('group health counts report boundaries and precedence and limits versions to normal reports', t => {
  const { registry, report, detail, assign } = fixture(t,
    ['a', 'a', 'a', 'a', 'a', 'a', 'a', 'a', 'b', 'b', 'b'], {
      collectionOutages: [{ site: 'b', lastConfirmedAt: null }],
      versionTargets: { linux: '2.0.0' },
    })
  report(0, 180_000)
  report(1, 180_001, 'linux', '2.0.0')
  report(2, 900_000)
  report(3, 900_001)
  report(4, -1, 'linux', '2.0.0')
  report(6, 0, 'linux', '2.0.0')
  report(7, 0, 'macos')
  report(8, -1)
  report(9, -1)
  const revision = detail('pc9').reportControl.revision
  registry.controlReport(admin, 'pc9', { action: 'suspend', revision })

  const group = assign('pc1', 'Shared label')
  assign('pc5', 'Shared label')
  assert.deepEqual(registry.groupHealth(admin, query('a')), expected(registry, 'a', null, 6,
    { pending: 1, never: 1, delayed: 2, longUnreported: 1, normal: 3 },
    { below: 1, met: 1, unconfigured: 1 }))
  assert.deepEqual(registry.groupHealth(admin, query('a', group)), expected(registry, 'a', group, 0,
    { pending: 1, normal: 1 }, { below: 1 }))
  assert.deepEqual(registry.groupHealth(admin, query('b')), expected(registry, 'b', null, 3,
    { suspended: 1, outage: 2 }))
})

test('same labels stay site scoped, and moving or retiring the last binding removes a group', t => {
  const { registry, devices, open, report, assign } = fixture(t, ['a', 'b'])
  report(0, 0)
  const groupA = assign('pc1', 'Shared label')
  const groupB = assign('pc2', 'Shared label')
  assert.deepEqual(registry.groupHealth(admin, query('a', groupA)),
    expected(registry, 'a', groupA, 0, { normal: 1 }, { unconfigured: 1 }))
  assert.deepEqual(registry.groupHealth(admin, query('b', groupB)),
    expected(registry, 'b', groupB, 0, { never: 1 }))
  assert.throws(() => registry.groupHealth(admin, query('a', groupB)), notFound)

  const moved = assign('pc1', 'Destination')
  assert.throws(() => registry.groupHealth(admin, query('a', groupA)), notFound)
  assert.deepEqual(registry.groupHealth(admin, query('a', moved)),
    expected(registry, 'a', moved, 0, { normal: 1 }, { unconfigured: 1 }))

  const afterRetirement = open([devices[1]])
  assert.throws(() => afterRetirement.groupHealth(admin, query('a', moved)), notFound)
  assert.deepEqual(afterRetirement.groupHealth(admin, query('a')), expected(afterRetirement, 'a', null, 0))
})

test('group health rechecks membership and validates the full query', t => {
  const { registry } = fixture(t, [])
  assert.deepEqual(registry.groupHealth(admin, query('empty')), expected(registry, 'empty', null, 0))
  assert.throws(() => registry.groupHealth(admin, query('missing')), notFound)
  assert.throws(() => registry.groupHealth(admin, query('empty', 'a'.repeat(64))), notFound)
  assert.throws(() => registry.groupHealth(null, query('a')), { status: 401, code: 'unauthenticated' })
  assert.throws(() => registry.groupHealth({ ...viewer, role: 'admin' }, query('a')),
    { status: 403, code: 'forbidden' })
  assert.throws(() => registry.groupHealth({ ...admin, subject: 'changed' }, query('a')),
    { status: 403, code: 'no-membership' })
  for (const malformed of ['', 'site=', 'site=a%0A', 'site=a&site=b', 'site=a&extra=x',
    'site=a&group=', 'site=a&group=abc', `site=a&group=${'A'.repeat(64)}`,
    `site=a&group=${'a'.repeat(64)}%0A`, `site=a&group=${'a'.repeat(64)}&group=${'b'.repeat(64)}`]) {
    assert.throws(() => registry.groupHealth(admin, new URLSearchParams(malformed)),
      { status: 400, code: 'invalid-query' })
  }
})
