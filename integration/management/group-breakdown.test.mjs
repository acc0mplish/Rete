import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { createRegistry } from './registry.mjs'

const admin = { id: 'admin', issuer: 'issuer', subject: 'admin', role: 'admin', label: 'Admin', sites: [] }
const asOf = '2026-01-01T00:20:00.000Z'

function row(groupId, total, reports, versions = {}) {
  return {
    groupId,
    total,
    reports: {
      suspended: 0, outage: 0, pending: 0, never: 0, delayed: 0, longUnreported: 0, normal: 0,
      ...reports,
    },
    versions: { below: 0, met: 0, unknown: 0, unconfigured: 0, ...versions },
  }
}

function compare(registry, site, expected) {
  const { breakdown, ...whole } = registry.groupHealth(admin, new URLSearchParams({ site, breakdown: '1' }))
  assert.equal(whole.asOf, asOf)
  assert.deepEqual(whole, registry.groupHealth(admin, new URLSearchParams({ site })))
  assert.deepEqual(breakdown, expected)
  assert.equal(breakdown.reduce((sum, group) => sum + group.total, 0), whole.total)
  assert.equal(breakdown.find(group => group.groupId === null)?.total ?? 0, whole.unassigned)
  for (const column of ['reports', 'versions']) {
    for (const [key, count] of Object.entries(whole[column])) {
      assert.equal(breakdown.reduce((sum, group) => sum + group[column][key], 0), count, key)
    }
  }
}

test('SQLite group breakdown reconciles report and version columns across site-scoped groups and moves', t => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date(asOf) })
  const directory = mkdtempSync(join(tmpdir(), 'rete-group-breakdown-'))
  t.after(() => rmSync(directory, { force: true, recursive: true }))
  const db = join(directory, 'fleet.sqlite')
  const devices = Array.from({ length: 10 }, (_, index) => ({
    id: `pc${index + 1}`, name: 'Synthetic device', site: index < 8 ? 'a' : 'b',
    generation: 1, fingerprint: index.toString(16).padStart(64, '0'),
  }))
  const registry = createRegistry({
    db, devices, members: [admin], organization: { id: 'org', label: 'Organization' },
    sites: ['a', 'b', 'empty'].map(id => ({ id, label: id })),
    collectionOutages: [{ site: 'b', lastConfirmedAt: null }],
    versionTargets: { linux: '2.0.0' },
  })
  t.after(() => registry.close())

  const writer = new DatabaseSync(db)
  try {
    const setTime = writer.prepare('UPDATE installation SET received_at = ? WHERE id = ?')
    const reports = [
      [0, 0, 'linux', '1.0.0'],
      [1, 0, 'linux', '2.0.0'],
      [2, 0, 'macos', '1.0.0'],
      [3, -1, 'linux', '2.0.0'],
      [4, 180_001, 'linux', '2.0.0'],
      [5, 900_001, 'linux', '2.0.0'],
      [7, 0, 'linux', '1.0.0'],
      [8, -1, 'linux', '2.0.0'],
      [9, -1, 'linux', '2.0.0'],
    ]
    for (const [index, age, os, version] of reports) {
      const { id, generation, fingerprint } = devices[index]
      registry.report(fingerprint, { id, generation, sequence: 1, os, version })
      setTime.run(new Date(Date.parse(asOf) - age).toISOString(), id)
    }
  } finally {
    writer.close()
  }

  const detail = id => registry.detail(admin, id).device
  function assign(id, group) {
    registry.assign(admin, { targets: [{ id, editVersion: detail(id).editVersion }], changes: { group } })
    return detail(id).group.id
  }
  const sharedA = assign('pc1', 'Shared label')
  assign('pc4', 'Shared label')
  const otherA = assign('pc2', 'Other label')
  assign('pc5', 'Other label')
  const sharedB = assign('pc9', 'Shared label')
  assert.notEqual(sharedA, sharedB)
  for (const id of ['pc8', 'pc9']) {
    registry.controlReport(admin, id, { action: 'suspend', revision: detail(id).reportControl.revision })
  }

  const sortedA = [sharedA, otherA].sort()
  const first = new Map([
    [sharedA, row(sharedA, 2, { normal: 1, pending: 1 }, { below: 1 })],
    [otherA, row(otherA, 2, { normal: 1, delayed: 1 }, { met: 1 })],
  ])
  for (const id of [...sortedA, sharedB]) assert.match(id, /^[0-9a-f]{64}$/)
  const unassigned = row(null, 4, { normal: 1, longUnreported: 1, never: 1, suspended: 1 }, { unconfigured: 1 })
  compare(registry, 'a', [...sortedA.map(id => first.get(id)), unassigned])
  compare(registry, 'b', [row(sharedB, 1, { suspended: 1 }), row(null, 1, { outage: 1 })])
  compare(registry, 'empty', [])

  assign('pc1', 'Other label')
  assign('pc4', 'Other label')
  compare(registry, 'a', [
    row(otherA, 4, { normal: 2, pending: 1, delayed: 1 }, { below: 1, met: 1 }),
    unassigned,
  ])
  assert.throws(() => registry.groupHealth(admin, new URLSearchParams({ site: 'a', group: sharedA })),
    { status: 404, code: 'not-found' })
})
