import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { createRegistry } from './registry.mjs'
import { validDesktopBuild } from './registry/validation.mjs'

const desktopBuild = {
  schemaVersion: 1, version: '1.2.3-rc.1+build.5', os: 'linux', profile: 'agent',
  terminalExcluded: false, microphoneExcluded: true,
}
const features = { profile: 'full', modules: { terminal: 'available' } }
const frontendBuild = { profile: 'full', terminal: true, clipboard: false }
const preflight = { arch: 'arm64', requiredMiB: 128, space: 'enough',
  session: 'wayland', capture: 'approval-required', input: 'unknown' }
const policyObservation = { terminal: { version: 1, local: 'allow', effective: 'deny' } }
const admin = { id: 'admin', role: 'admin', label: 'Admin', issuer: 'issuer', subject: 'admin', sites: [] }
const viewer = { ...admin, id: 'viewer', subject: 'viewer', role: 'viewer', sites: ['a'] }
const outside = { ...viewer, id: 'outside', subject: 'outside', sites: ['b'] }
const device = { id: 'pc1', site: 'a', generation: 1, fingerprint: 'a'.repeat(64), name: 'PC' }
const invalidReport = { status: 400, code: 'invalid-report' }

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'rete-desktop-build-'))
  const db = join(dir, 'registry.sqlite')
  const config = {
    db, devices: [device], organization: { id: 'org', label: 'Organization' },
    sites: [{ id: 'a', label: 'Site A' }, { id: 'b', label: 'Site B' }],
    members: [admin, viewer, outside],
  }
  let registry = createRegistry(config)
  const inspect = new DatabaseSync(db)
  t.after(() => {
    inspect.close()
    registry?.close()
    rmSync(dir, { recursive: true, force: true })
  })
  return {
    inspect,
    rows: () => inspect.prepare('SELECT * FROM report_desktop_build').all(),
    restart(devices = [device]) {
      registry.close()
      registry = undefined
      registry = createRegistry({ ...config, devices })
    },
    submit(sequence, evidence, fingerprint = device.fingerprint) {
      return registry.report(fingerprint, {
        id: device.id, generation: device.generation, sequence,
        os: desktopBuild.os, version: desktopBuild.version, ...evidence,
      })
    },
    detail: (member = admin) => registry.detail(member, device.id, member === admin).device,
    list: () => registry.list(admin, new URLSearchParams()).items,
  }
}

test('desktop build requires an exact schema and binds version and OS in SQLite reports', t => {
  assert.equal(validDesktopBuild(desktopBuild), true)
  const { microphoneExcluded, ...missingFlag } = desktopBuild
  const f = fixture(t)
  for (const value of [
    null, undefined, [], missingFlag, { ...desktopBuild, receivedAt: 'now' },
    { ...desktopBuild, schemaVersion: '1' }, { ...desktopBuild, version: '1.2.3-01' },
    { ...desktopBuild, version: '1.2.3\n' }, { ...desktopBuild, os: 'freebsd' },
    { ...desktopBuild, profile: 'unknown' }, { ...desktopBuild, terminalExcluded: 0 },
    { ...desktopBuild, microphoneExcluded: 'true' },
  ]) {
    assert.equal(validDesktopBuild(value), false)
    assert.throws(() => f.submit(1, { desktopBuild: value }), invalidReport)
  }
  for (const evidence of [
    { desktopBuild, features }, { desktopBuild, frontendBuild },
    { desktopBuild, version: '1.2.4' }, { desktopBuild, os: 'windows' },
  ]) {
    assert.throws(() => f.submit(1, evidence), invalidReport)
  }
  assert.throws(() => f.submit(1, { desktopBuild }, 'b'.repeat(64)), { status: 403, code: 'forbidden' })
  assert.deepEqual(f.rows(), [])
  assert.deepEqual(f.submit(1, { desktopBuild, preflight, policyObservation }), { accepted: true })
  const { lastReportAt, policyEvidence, preflight: savedPreflight } = f.detail()
  assert.equal(savedPreflight.receivedAt, lastReportAt)
  assert.deepEqual(policyEvidence.terminal, { ...policyObservation.terminal, receivedAt: lastReportAt })
})

test('desktop build replaces current feature evidence, persists across restart and stays detail-only', t => {
  const f = fixture(t)
  f.submit(1, { frontendBuild })
  assert.ok(f.detail().frontendBuild)
  f.submit(2, { features })
  assert.equal(f.detail().profile.kind, 'observed')
  f.submit(3, { desktopBuild })
  f.restart()
  const current = f.detail()
  assert.deepEqual(current.desktopBuild, { ...desktopBuild, receivedAt: current.lastReportAt })
  assert.deepEqual(current.profile, { kind: 'missing', reason: 'not-collected', observedAt: null })
  assert.deepEqual(current.capabilities, [])
  assert.deepEqual(current.featureHistory, [{ sequence: 2, modules: features.modules }])
  assert.equal(Object.hasOwn(current, 'frontendBuild'), false)
  assert.deepEqual(f.detail(viewer).desktopBuild, current.desktopBuild)
  assert.throws(() => f.detail(outside), { status: 404, code: 'not-found' })
  assert.equal(Object.hasOwn(f.list()[0], 'desktopBuild'), false)
  assert.throws(() => f.submit(3, {}), { status: 409, code: 'invalid-sequence' })

  const newer = { ...desktopBuild, version: '1.2.4', profile: 'controller' }
  f.submit(4, { desktopBuild: newer, version: newer.version })
  assert.equal(f.rows()[0].sequence, 4)
  const updated = f.detail()
  assert.deepEqual(updated.desktopBuild, { ...newer, receivedAt: updated.lastReportAt })
  f.submit(5, {})
  assert.deepEqual(f.rows(), [])
  assert.equal(Object.hasOwn(f.detail(), 'desktopBuild'), false)

  f.submit(6, { frontendBuild })
  f.submit(7, { desktopBuild })
  assert.equal(Object.hasOwn(f.detail(), 'frontendBuild'), false)
  f.restart([{ ...device, site: 'b' }])
  assert.deepEqual(f.rows(), [])
  assert.equal(Object.hasOwn(f.detail(), 'desktopBuild'), false)
})

test('desktop persistence failures roll back report, history and evidence', async t => {
  for (const [action, evidence, triggerBody] of [
    ['INSERT', { desktopBuild }, "RAISE(ABORT, 'desktop build failed')"],
    ['INSERT', { desktopBuild }, 'RAISE(IGNORE)'],
    ['UPDATE', { desktopBuild }, 'RAISE(IGNORE)'],
    ['DELETE', { frontendBuild }, 'RAISE(IGNORE)'],
  ]) {
    await t.test(`${action}: ${triggerBody}`, t => {
      const f = fixture(t)
      f.submit(1, action === 'INSERT' ? { features } : { desktopBuild })
      const snapshot = () => ['installation', 'report_history', 'report_features',
        'report_frontend_build', 'report_desktop_build']
        .map(table => f.inspect.prepare(`SELECT * FROM ${table}`).all())
      const before = snapshot()
      f.inspect.exec(`CREATE TRIGGER fail_desktop BEFORE ${action} ON report_desktop_build
        BEGIN SELECT ${triggerBody}; END;`)
      assert.throws(() => f.submit(2, evidence), /desktop build failed|Report write did not affect one row/)
      assert.deepEqual(snapshot(), before)
      f.inspect.exec('DROP TRIGGER fail_desktop')
      assert.deepEqual(f.submit(2, evidence), { accepted: true })
    })
  }
})

test('detail rejects invalid stored desktop builds without exposing stored fields', t => {
  const f = fixture(t)
  f.submit(1, { desktopBuild })
  const replace = f.inspect.prepare('UPDATE report_desktop_build SET desktop_build = ?')
  for (const stored of [
    '{', 'null', JSON.stringify({ ...desktopBuild, unlisted: 'private' }),
    JSON.stringify({ ...desktopBuild, os: 'windows' }),
    JSON.stringify({ ...desktopBuild, version: '1.2.4' }),
  ]) {
    replace.run(stored)
    assert.throws(() => f.detail(viewer), { status: 503, code: 'unavailable' })
    assert.throws(() => f.list(), { status: 503, code: 'unavailable' })
  }
})

test('desktop detail requires matching latest report history', async t => {
  for (const [name, sql] of [
    ['different time', "UPDATE report_history SET received_at = '2000-01-01T00:00:00.000Z'"],
    ['different version', "UPDATE report_history SET version = '1.2.4'"],
    ['different OS', "UPDATE report_history SET os = 'windows'"],
    ['missing row', 'DELETE FROM report_history'],
    ['newer row', `INSERT INTO report_history (binding, sequence, received_at, os, version)
      SELECT binding, sequence + 1, received_at, os, version FROM report_history`],
  ]) {
    await t.test(name, t => {
      const f = fixture(t)
      f.submit(1, { desktopBuild })
      assert.equal(f.inspect.prepare(sql).run().changes, 1)
      assert.throws(() => f.detail(viewer), { status: 503, code: 'unavailable' })
      assert.throws(() => f.list(), { status: 503, code: 'unavailable' })
    })
  }
})

test('desktop detail rejects conflicting evidence only at the current sequence', t => {
  const f = fixture(t)
  f.submit(1, { features })
  f.submit(2, { desktopBuild })
  const { binding } = f.rows()[0]
  for (const [table, value] of [['report_features', features], ['report_frontend_build', frontendBuild]]) {
    f.inspect.prepare(`INSERT INTO ${table} VALUES (?, 2, ?)`).run(binding, JSON.stringify(value))
    assert.throws(() => f.detail(), { status: 503, code: 'unavailable' })
    assert.throws(() => f.list(), { status: 503, code: 'unavailable' })
    f.inspect.exec(`DELETE FROM ${table}`)
  }
  const update = f.inspect.prepare('UPDATE report_history SET feature_modules = ? WHERE sequence = 2')
  update.run(JSON.stringify(features.modules))
  assert.throws(() => f.detail(viewer), { status: 503, code: 'unavailable' })
  assert.throws(() => f.list(), { status: 503, code: 'unavailable' })
  update.run(null)
  assert.deepEqual(f.detail().featureHistory, [{ sequence: 1, modules: features.modules }])
})
