import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { createRegistry } from './registry.mjs'

const now = Date.parse('2026-12-27T00:00:00Z')
const device = { id: 'pc1', site: 'north', generation: 1, fingerprint: 'a'.repeat(64), name: 'Test PC' }
const admin = { id: 'admin', issuer: 'issuer', subject: 'a', label: 'Admin', role: 'admin', sites: [] }
const viewer = { ...admin, id: 'viewer', subject: 'v', role: 'viewer', sites: ['north'] }
const build = {
  schemaVersion: 1, os: 'linux', version: '1.2.3', profile: 'agent',
  terminalExcluded: false, microphoneExcluded: true,
}
const unavailable = { status: 503, code: 'unavailable' }

function fixture(t) {
  t.mock.timers.enable({ apis: ['Date'], now })
  const directory = mkdtempSync(join(tmpdir(), 'rete-desktop-history-d1-'))
  const db = join(directory, 'registry.sqlite')
  let registry
  let installation
  let sql
  t.after(() => {
    registry?.close()
    sql?.close()
    rmSync(directory, { recursive: true, force: true })
  })
  function reopen(replacement = installation ?? device) {
    sql?.close()
    sql = undefined
    registry?.close()
    registry = undefined
    installation = replacement
    registry = createRegistry({
      db, devices: [installation], organization: { id: 'org', label: 'Organization' },
      sites: [{ id: 'north', label: 'North' }, { id: 'south', label: 'South' }], members: [admin, viewer],
    })
    sql = new DatabaseSync(db)
  }
  reopen()
  return {
    reopen,
    get sql() { return sql },
    get registry() { return registry },
    submit(sequence, desktopBuild) {
      return registry.report(installation.fingerprint, {
        id: installation.id, generation: installation.generation, sequence, os: build.os,
        version: build.version, ...(desktopBuild !== undefined && { desktopBuild }),
      })
    },
    detail: () => registry.detail(admin, device.id, false, false, true).device,
    rows: () => sql.prepare('SELECT * FROM report_history ORDER BY sequence DESC').all(),
  }
}

test('desktop history persists the last 20 accepted reports with exact public fields', t => {
  const f = fixture(t)
  assert.deepEqual(f.detail().desktopHistory, [])
  const expected = []
  for (let sequence = 1; sequence <= 21; sequence++) {
    const evidence = sequence === 21 ? undefined : { ...build, terminalExcluded: sequence % 2 === 0 }
    assert.deepEqual(f.submit(sequence, evidence), { accepted: true })
    expected.unshift({ sequence, build: evidence ?? null })
    t.mock.timers.tick(1000)
  }
  expected.pop()
  const rows = f.rows()
  assert.deepEqual(rows.map(({ sequence, desktop_build }) => ({
    sequence, desktop_build,
  })), expected.map(({ sequence, build }) => ({ sequence, desktop_build: JSON.stringify(build) })))
  assert.throws(() => f.submit(21, build), { status: 409, code: 'invalid-sequence' })
  assert.throws(() => f.submit(22, { ...build, version: '2.0.0' }), { status: 400, code: 'invalid-report' })
  assert.deepEqual(f.rows(), rows)
  f.reopen()
  const detail = f.detail()
  assert.deepEqual(detail.desktopHistory, expected)
  assert.deepEqual(detail.recentReports, rows.map(({ sequence, received_at, os, version }) => ({
    sequence, receivedAt: received_at, os, version,
  })))
})

test('migration and restart reconstruction keep SQL NULL alongside current desktop evidence', t => {
  const f = fixture(t)
  assert.deepEqual(f.submit(1, build), { accepted: true })
  const current = f.registry.detail(admin, device.id).device
  assert.deepEqual(current.desktopBuild, { ...build, receivedAt: new Date(now).toISOString() })

  function checkLegacyHistory() {
    assert.deepEqual(f.rows().map(row => row.desktop_build), [null])
    const detail = f.detail()
    assert.deepEqual(detail.desktopBuild, current.desktopBuild)
    assert.deepEqual(detail.recentReports, current.recentReports)
    assert.deepEqual(detail.desktopHistory, [{ sequence: 1, build: null }])
  }

  f.sql.exec('ALTER TABLE report_history DROP COLUMN desktop_build')
  f.reopen()
  checkLegacyHistory()

  f.sql.exec('DELETE FROM report_history')
  f.reopen()
  checkLegacyHistory()

  t.mock.timers.tick(1000)
  assert.deepEqual(f.submit(2, build), { accepted: true })
  f.reopen()
  assert.deepEqual(f.detail().desktopHistory, [{ sequence: 2, build }, { sequence: 1, build: null }])
})

test('desktop history is opt-in and administrator-only', t => {
  const f = fixture(t)
  assert.deepEqual(f.submit(1, build), { accepted: true })
  const { registry } = f
  const ordinary = registry.detail(admin, device.id)
  assert.deepEqual(f.detail(), { ...ordinary.device, desktopHistory: [{ sequence: 1, build }] })
  for (const member of [viewer, { ...viewer, role: 'admin' }]) {
    assert.throws(() => registry.detail(member, device.id, false, false, true), {
      status: 403, code: 'forbidden',
    })
  }
  for (const response of [
    ordinary, registry.detail(viewer, device.id), registry.detail(admin, device.id, true, true),
    registry.list(admin, new URLSearchParams()), registry.list(viewer, new URLSearchParams()),
  ]) {
    assert.doesNotMatch(JSON.stringify(response), /"(desktopHistory|desktop_build)"/)
  }
})

test('desktop history remains visible for delayed and suspended reporting', t => {
  const f = fixture(t)
  assert.deepEqual(f.submit(1, build), { accepted: true })
  const expected = [{ sequence: 1, build }]
  t.mock.timers.tick(180_001)
  assert.equal(f.detail().reportState, 'delayed')
  assert.deepEqual(f.detail().desktopHistory, expected)
  const { revision } = f.detail().reportControl
  f.registry.controlReport(admin, device.id, { action: 'suspend', revision })
  assert.equal(f.detail().reportControl.suspended, true)
  assert.deepEqual(f.detail().desktopHistory, expected)
  f.reopen()
  assert.deepEqual(f.detail().desktopHistory, expected)
})

test('generation replacement clears history and accepts a fresh sequence', t => {
  const f = fixture(t)
  assert.deepEqual(f.submit(7, build), { accepted: true })
  f.reopen({ ...device, generation: 2, fingerprint: 'b'.repeat(64) })
  assert.deepEqual(f.rows(), [])
  assert.deepEqual(f.detail().recentReports, [])
  assert.deepEqual(f.detail().desktopHistory, [])
  const next = { ...build, microphoneExcluded: false }
  assert.deepEqual(f.submit(1, next), { accepted: true })
  assert.deepEqual(f.detail().desktopHistory, [{ sequence: 1, build: next }])
})

test('site move clears receipt and history while retaining the accepted sequence', t => {
  const f = fixture(t)
  assert.deepEqual(f.submit(7, build), { accepted: true })
  f.reopen({ ...device, site: 'south' })
  assert.equal(f.detail().lastReportAt, null)
  assert.deepEqual(f.detail().recentReports, [])
  assert.deepEqual(f.detail().desktopHistory, [])
  assert.throws(() => f.submit(7, build), { status: 409, code: 'invalid-sequence' })
  assert.deepEqual(f.submit(8), { accepted: true })
  assert.deepEqual(f.detail().desktopHistory, [{ sequence: 8, build: null }])
})

test('desktop history rejects corrupt rows and contradictory current evidence', t => {
  const f = fixture(t)
  assert.deepEqual(f.submit(1, build), { accepted: true })
  t.mock.timers.tick(1000)
  assert.deepEqual(f.submit(2, build), { accepted: true })
  const ordinary = f.registry.detail(admin, device.id)
  const update = f.sql.prepare('UPDATE report_history SET desktop_build = ? WHERE sequence = ?')
  for (const damaged of [
    '{', '[]', JSON.stringify({ ...build, extra: true }),
    JSON.stringify({ ...build, os: 'windows' }), JSON.stringify({ ...build, version: '2.0.0' }),
  ]) {
    update.run(damaged, 1)
    assert.throws(f.detail, unavailable)
    assert.deepEqual(f.registry.detail(admin, device.id), ordinary)
  }
  update.run(JSON.stringify(build), 1)
  f.sql.exec("UPDATE report_history SET feature_modules = '{}' WHERE sequence = 1")
  assert.throws(f.detail, unavailable)
  f.sql.exec('UPDATE report_history SET feature_modules = NULL WHERE sequence = 1')
  for (const contradictory of ['null', JSON.stringify({ ...build, microphoneExcluded: false })]) {
    update.run(contradictory, 2)
    assert.throws(f.detail, unavailable)
  }
  update.run(JSON.stringify(build), 2)
  assert.deepEqual(f.detail().desktopHistory, [{ sequence: 2, build }, { sequence: 1, build }])
  f.sql.exec('DELETE FROM report_history WHERE sequence = 2')
  assert.throws(f.detail, unavailable)
})

test('desktop history rolls back failed report writes and accepts the same sequence on retry', async t => {
  for (const [name, operation, fault] of [
    ['ignored history insert', 'INSERT ON report_history', 'RAISE(IGNORE)'],
    ['failed current build update', 'UPDATE ON report_desktop_build', "RAISE(ABORT, 'desktop build failed')"],
  ]) {
    await t.test(name, t => {
      const f = fixture(t)
      assert.deepEqual(f.submit(1, build), { accepted: true })
      t.mock.timers.tick(1000)
      const previousDetail = f.detail()
      const previousHistory = f.rows()
      const installations = f.sql.prepare('SELECT * FROM installation')
      const currentBuilds = f.sql.prepare('SELECT * FROM report_desktop_build')
      const previousInstallations = installations.all()
      const previousBuilds = currentBuilds.all()
      const next = { ...build, microphoneExcluded: false }

      f.sql.exec(`CREATE TRIGGER fail_report BEFORE ${operation}
        BEGIN SELECT ${fault}; END;`)
      assert.throws(() => f.submit(2, next), /desktop build failed|Report write did not affect one row/)
      assert.deepEqual(installations.all(), previousInstallations)
      assert.deepEqual(currentBuilds.all(), previousBuilds)
      assert.deepEqual(f.rows(), previousHistory)
      assert.deepEqual(f.detail(), previousDetail)

      f.sql.exec('DROP TRIGGER fail_report')
      assert.deepEqual(f.submit(2, next), { accepted: true })
      const detail = f.detail()
      assert.deepEqual(detail.desktopBuild, { ...next, receivedAt: new Date(now + 1000).toISOString() })
      assert.deepEqual(detail.desktopHistory, [{ sequence: 2, build: next }, { sequence: 1, build }])
    })
  }
})
