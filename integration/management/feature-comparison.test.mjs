import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { createRegistry } from './registry.mjs'

const now = Date.parse('2026-12-27T00:00:00Z')
const device = { id: 'pc1', site: 'north', generation: 1, fingerprint: 'a'.repeat(64), name: 'Test PC' }
const admin = { id: 'admin', role: 'admin', label: 'Admin', issuer: 'issuer', subject: 'admin', sites: [] }
const viewer = { ...admin, id: 'viewer', role: 'viewer', subject: 'viewer', sites: ['north'] }
const build = {
  schemaVersion: 1, os: 'linux', version: '1.2.3', profile: 'controller',
  terminalExcluded: false, microphoneExcluded: true,
}
const frontendBuild = { profile: 'agent', terminal: true, clipboard: false }
const invalidReport = { status: 400, code: 'invalid-report' }

function fixture(t) {
  t.mock.timers.enable({ apis: ['Date'], now })
  const directory = mkdtempSync(join(tmpdir(), 'rete-feature-comparison-'))
  const db = join(directory, 'registry.sqlite')
  const sql = new DatabaseSync(db, { open: false })
  let registry
  t.after(() => {
    registry?.close()
    if (sql.isOpen) sql.close()
    rmSync(directory, { recursive: true, force: true })
  })

  function reopen(site = device.site) {
    registry?.close()
    registry = undefined
    registry = createRegistry({
      db, devices: [{ ...device, site }], organization: { id: 'org', label: 'Organization' },
      sites: [{ id: 'north', label: 'North' }, { id: 'south', label: 'South' }], members: [admin, viewer],
    })
  }
  reopen()
  sql.open()

  return {
    reopen,
    detail: (member = admin, includeDesktopHistory = true) =>
      registry.detail(member, device.id, false, false, includeDesktopHistory).device,
    list: member => registry.list(member, new URLSearchParams()).items,
    submit: (sequence, evidence = {}) => registry.report(device.fingerprint, {
      id: device.id, generation: device.generation, sequence, os: build.os,
      version: sequence === 1 ? build.version : '1.2.4', ...evidence,
    }),
    rows: () => sql.prepare(`
      SELECT sequence, desktop_build, feature_modules FROM report_history ORDER BY sequence DESC
    `).all(),
  }
}

function assertCurrentFeatures(detail, features, receivedAt) {
  assert.deepEqual(detail.profile, { kind: 'observed', value: features.profile, observedAt: receivedAt })
  assert.deepEqual(
    detail.capabilities.map(({ id, available, reportedStatus }) => [id, available, reportedStatus]),
    Object.entries(features.modules).map(([id, status]) => [
      id, { kind: 'observed', value: status === 'available', observedAt: receivedAt }, status,
    ]),
  )
  assert.equal(Object.hasOwn(detail, 'desktopBuild'), false)
  assert.equal(Object.hasOwn(detail, 'frontendBuild'), false)
}

for (const [name, features] of [
  ['controller without host', { profile: 'controller', modules: { terminal: 'available' } }],
  ['controller with inapplicable host', {
    profile: 'controller', modules: { terminal: 'policy-blocked', 'core.host': 'not-applicable' },
  }],
  ['agent', { profile: 'agent', modules: { terminal: 'not-included', 'core.host': 'available' } }],
  ['full', { profile: 'full', modules: { terminal: 'available', 'core.host': 'permission-required' } }],
]) {
  test(`SQLite keeps prior build and latest feature evidence distinct for ${name}`, t => {
    const f = fixture(t)
    assert.deepEqual(f.submit(1, { desktopBuild: build }), { accepted: true })
    t.mock.timers.tick(1000)
    assert.deepEqual(f.submit(2, { features }), { accepted: true })
    f.reopen()

    const detail = f.detail()
    const receivedAt = new Date(now + 1000).toISOString()
    assert.deepEqual(detail.recentReports, [
      { sequence: 2, receivedAt, os: build.os, version: '1.2.4' },
      { sequence: 1, receivedAt: new Date(now).toISOString(), os: build.os, version: build.version },
    ])
    assert.deepEqual(detail.desktopHistory, [{ sequence: 2, build: null }, { sequence: 1, build }])
    assert.deepEqual(detail.featureHistory, [{ sequence: 2, modules: features.modules }])
    assertCurrentFeatures(detail, features, receivedAt)
    assert.deepEqual(f.rows().map(({ sequence, desktop_build, feature_modules }) => [
      sequence, JSON.parse(desktop_build), feature_modules && JSON.parse(feature_modules),
    ]), [[2, null, features.modules], [1, build, null]])

    const nextBuild = { ...build, version: '1.2.4', profile: features.profile }
    t.mock.timers.tick(1000)
    assert.deepEqual(f.submit(3, { desktopBuild: nextBuild }), { accepted: true })
    f.reopen()
    const reversed = f.detail()
    assert.deepEqual(reversed.desktopBuild, { ...nextBuild, receivedAt: new Date(now + 2000).toISOString() })
    assert.deepEqual(reversed.desktopHistory, [
      { sequence: 3, build: nextBuild }, { sequence: 2, build: null }, { sequence: 1, build },
    ])
    assert.deepEqual(reversed.featureHistory, [{ sequence: 2, modules: features.modules }])
    assert.deepEqual(reversed.capabilities, [])
  })
}

test('mixed evidence and invalid profile or host combinations leave the latest report intact', t => {
  const f = fixture(t)
  const features = { profile: 'full', modules: { terminal: 'available', 'core.host': 'available' } }
  assert.deepEqual(f.submit(1, { features }), { accepted: true })
  const previous = f.detail()
  const rows = f.rows()
  const nextBuild = { ...build, version: '1.2.4' }

  for (const evidence of [
    { features, desktopBuild: nextBuild },
    { features, frontendBuild },
    { desktopBuild: nextBuild, frontendBuild },
    { features: { ...features, profile: 'unknown' } },
    { features: { ...features, profile: 'controller' } },
    ...['agent', 'full'].map(profile => ({
      features: { profile, modules: { terminal: 'available', 'core.host': 'not-applicable' } },
    })),
  ]) {
    assert.throws(() => f.submit(2, evidence), invalidReport)
    assert.deepEqual(f.detail(), previous)
    assert.deepEqual(f.rows(), rows)
  }

  assert.deepEqual(f.submit(2), { accepted: true })
  const ordinary = f.detail()
  assert.deepEqual(ordinary.desktopHistory, [{ sequence: 2, build: null }, { sequence: 1, build: null }])
  assert.deepEqual(ordinary.featureHistory, [{ sequence: 1, modules: features.modules }])
  assert.deepEqual(ordinary.profile, { kind: 'missing', reason: 'not-collected', observedAt: null })
  assert.deepEqual(ordinary.capabilities, [])
})

test('viewer cannot read comparison history and site reassignment removes earlier evidence', t => {
  const f = fixture(t)
  const features = { profile: 'agent', modules: { 'core.host': 'available' } }
  assert.deepEqual(f.submit(1, { desktopBuild: build }), { accepted: true })
  assert.deepEqual(f.submit(2, { features }), { accepted: true })
  assert.throws(() => f.detail(viewer), { status: 403, code: 'forbidden' })
  const viewerDetail = f.detail(viewer, false)
  assert.deepEqual(viewerDetail.capabilities, f.detail().capabilities)
  for (const record of [viewerDetail, ...f.list(admin), ...f.list(viewer)]) {
    assert.equal(record.id, device.id)
    assert.equal(Object.hasOwn(record, 'desktopHistory'), false)
    assert.equal(Object.hasOwn(record, 'featureHistory'), false)
  }
  assert.equal(Object.hasOwn(f.detail(admin, false), 'desktopHistory'), false)

  f.reopen('south')
  const moved = f.detail()
  assert.equal(moved.lastReportAt, null)
  assert.deepEqual(moved.recentReports, [])
  assert.deepEqual(moved.desktopHistory, [])
  assert.equal(Object.hasOwn(moved, 'featureHistory'), false)
  assert.deepEqual(moved.capabilities, [])
  assert.deepEqual(f.rows(), [])
  assert.throws(() => f.detail(viewer, false), { status: 404, code: 'not-found' })
  assert.throws(() => f.submit(2, { features }), { status: 409, code: 'invalid-sequence' })

  assert.deepEqual(f.submit(3, { features }), { accepted: true })
  const fresh = f.detail()
  assertCurrentFeatures(fresh, features, fresh.lastReportAt)
  assert.deepEqual(fresh.recentReports.map(({ sequence }) => sequence), [3])
  assert.deepEqual(fresh.desktopHistory, [{ sequence: 3, build: null }])
  assert.deepEqual(fresh.featureHistory, [{ sequence: 3, modules: features.modules }])
})
