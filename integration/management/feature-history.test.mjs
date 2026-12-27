import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { createRegistry } from './registry.mjs'

const id = 'pc1'
const device = { id, site: 'a', generation: 1, fingerprint: 'a'.repeat(64), name: 'Office PC' }
const admin = { id: 'admin', role: 'admin', label: 'Admin', issuer: 'issuer', subject: 'admin', sites: [] }
const viewer = { ...admin, id: 'viewer', subject: 'viewer', role: 'viewer', sites: ['a'] }
const group = 'Lab'
const reader = {
  id: 'reader', organizationId: 'org', siteId: 'a',
  groupId: createHash('sha256').update(JSON.stringify(['a', group])).digest('hex'),
  permission: 'inventory:read', expiresAt: '2099-01-01T00:00:00.000Z',
}
const full = { profile: 'full', modules: { terminal: 'available', 'clipboard.text-image': 'permission-required' } }
const controller = { profile: 'controller', modules: { terminal: 'policy-blocked', 'core.host': 'not-applicable' } }

function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), 'rete-feature-history-'))
  const db = join(directory, 'registry.sqlite')
  const sql = new DatabaseSync(db)
  let registry
  t.after(() => {
    registry?.close()
    sql.close()
    rmSync(directory, { recursive: true, force: true })
  })
  return {
    sql,
    reopen(devices = [device]) {
      registry?.close()
      registry = undefined
      registry = createRegistry({
        db, devices, organization: { id: 'org', label: 'Organization' },
        sites: [{ id: 'a', label: 'Site A' }], members: [admin, viewer], serviceReaders: [reader],
      })
      return registry
    },
    submit(sequence, features, installation = device) {
      return registry.report(installation.fingerprint, {
        id, generation: installation.generation, sequence, os: 'linux', version: `1.0.${sequence}`,
        ...(features && { features }),
      })
    },
    detail: (member = admin) => registry.detail(member, id).device,
    rows() {
      const connection = new DatabaseSync(db, { readOnly: true })
      try {
        return connection.prepare('SELECT * FROM report_history ORDER BY sequence DESC').all()
      } finally {
        connection.close()
      }
    },
  }
}

test('feature history uses the latest 20 accepted reports across restart and stays in administrator detail', t => {
  const f = fixture(t)
  const registry = f.reopen()
  assert.equal(Object.hasOwn(f.detail(), 'featureHistory'), false)
  registry.assign(admin, {
    targets: [{ id, editVersion: f.detail().editVersion }],
    changes: { group },
  })
  for (let sequence = 1; sequence <= 22; sequence++) {
    const features = sequence === 22 ? controller : sequence % 2 ? full : undefined
    assert.deepEqual(f.submit(sequence, features), { accepted: true })
  }
  const expected = Array.from({ length: 20 }, (_, index) => 22 - index)
  const expectedFeatures = [
    { sequence: 22, modules: controller.modules },
    ...expected.filter(sequence => sequence % 2).map(sequence => ({ sequence, modules: full.modules })),
  ]
  const before = f.rows()
  assert.deepEqual(before.map(row => row.sequence), expected)
  assert.deepEqual(before.map(({ sequence, feature_modules: modules }) => [sequence, modules && JSON.parse(modules)]),
    expected.map(sequence => [sequence, expectedFeatures.find(entry => entry.sequence === sequence)?.modules ?? null]))
  assert.throws(() => f.submit(22, full), { status: 409, code: 'invalid-sequence' })
  assert.throws(() => f.submit(23, { ...full, modules: { terminal: 'not-applicable' } }),
    { status: 400, code: 'invalid-report' })
  assert.deepEqual(f.rows(), before)

  const reopened = f.reopen()
  assert.deepEqual(f.detail().featureHistory, expectedFeatures)
  const recentReports = before.map(({ sequence, received_at: receivedAt, os, version }) => ({
    sequence, receivedAt, os, version,
  }))
  assert.deepEqual(f.detail().recentReports, recentReports)
  const memberDevice = f.detail(viewer)
  assert.deepEqual(memberDevice.recentReports, recentReports)
  assert.deepEqual(memberDevice.capabilities, f.detail().capabilities)
  assert.equal(memberDevice.capabilities.length, 2)
  const list = member => reopened.list(member, new URLSearchParams()).items
  const serviceItems = reopened.serviceInventory(reader, new URLSearchParams()).items
  for (const items of [list(admin), list(viewer), serviceItems]) {
    assert.deepEqual(items.map(item => item.id), [id])
    assert.equal(Object.hasOwn(items[0], 'featureHistory'), false)
    assert.equal(Object.hasOwn(items[0], 'recentReports'), false)
  }
  assert.equal(Object.hasOwn(memberDevice, 'featureHistory'), false)

  assert.deepEqual(f.submit(23), { accepted: true })
  assert.equal(f.detail().recentReports[0].sequence, 23)
  assert.deepEqual(f.detail().featureHistory, expectedFeatures.slice(0, -1))
  assert.equal(f.rows()[0].feature_modules, null)
})

test('migration keeps existing history rows and current capabilities without backfilling feature history', t => {
  const f = fixture(t)
  f.reopen()
  assert.deepEqual(f.submit(1, full), { accepted: true })
  const recent = f.detail().recentReports
  const capabilities = f.detail().capabilities
  // Restore the previous history schema while retaining the latest report_features row.
  f.sql.exec('ALTER TABLE report_history DROP COLUMN feature_modules')
  for (let restart = 0; restart < 2; restart++) {
    f.reopen()
    assert.equal(f.rows()[0].feature_modules, null)
    assert.deepEqual(f.detail().recentReports, recent)
    assert.deepEqual(f.detail().capabilities, capabilities)
    assert.equal(Object.hasOwn(f.detail(), 'featureHistory'), false)
  }
  assert.deepEqual(f.submit(4, controller), { accepted: true })
  f.reopen()
  assert.deepEqual(f.detail().featureHistory, [{ sequence: 4, modules: controller.modules }])
  assert.deepEqual(f.detail().recentReports.slice(1), recent)
  assert.equal(f.rows()[1].feature_modules, null)
})

test('generation replacement starts a separate feature history', t => {
  const f = fixture(t)
  f.reopen()
  assert.deepEqual(f.submit(1, full), { accepted: true })
  const replacement = { ...device, generation: 2, fingerprint: 'b'.repeat(64) }
  f.reopen([replacement])
  assert.deepEqual(f.rows(), [])
  assert.equal(Object.hasOwn(f.detail(), 'featureHistory'), false)
  assert.deepEqual(f.submit(1, controller, replacement), { accepted: true })
  assert.deepEqual(f.detail().featureHistory, [{ sequence: 1, modules: controller.modules }])
})

test('stored invalid feature evidence does not leak into administrator detail', t => {
  const f = fixture(t)
  f.reopen()
  for (const sequence of [1, 2]) assert.deepEqual(f.submit(sequence, full), { accepted: true })
  const update = f.sql.prepare('UPDATE report_history SET feature_modules = ? WHERE sequence = ?')
  update.run('{malformed', 2)
  update.run(JSON.stringify({
    terminal: 'not-applicable', 'clipboard.text-image': 'unknown', 'core.host': { private: 'available' },
    unsupported: 'available',
  }), 1)

  assert.equal(Object.hasOwn(f.detail(), 'featureHistory'), false)
  assert.deepEqual(f.detail().recentReports.map(({ sequence }) => sequence), [2, 1])
})
