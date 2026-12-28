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
const base = { arch: 'x64', requiredMiB: 128, space: 'enough' }
const macos = { ...base, arch: 'arm64', screen: 'restart-required', input: 'denied' }
const windows = { ...base, install: 'system', service: 'running', tray: 'stopped', session: 'active' }
const linux = { ...base, session: 'wayland', capture: 'approval-required', input: 'unknown' }
const desktopBuild = {
  schemaVersion: 1, os: 'macos', version: '1.0.0', profile: 'agent',
  terminalExcluded: false, microphoneExcluded: true,
}
const policyObservation = { terminal: { version: 7, local: 'allow', effective: 'approval_required' } }
const unavailable = { status: 503, code: 'unavailable' }
const forbidden = { status: 403, code: 'forbidden' }

function fixture(t) {
  t.mock.timers.enable({ apis: ['Date'], now })
  const directory = mkdtempSync(join(tmpdir(), 'rete-preflight-history-'))
  const db = join(directory, 'registry.sqlite')
  let registry
  let installation = device
  let sql
  t.after(() => {
    sql?.close()
    registry?.close()
    rmSync(directory, { recursive: true, force: true })
  })

  function reopen(replacement = installation) {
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
    get registry() { return registry },
    get sql() { return sql },
    submit(sequence, os, preflight, other = {}) {
      return registry.report(installation.fingerprint, {
        id: installation.id, generation: installation.generation, sequence, os, version: '1.0.0',
        ...(preflight !== undefined && { preflight }),
        ...other,
      })
    },
    detail: () => registry.detail(admin, device.id, false, false, false, false, true).device,
    ordinary: () => registry.detail(admin, device.id).device,
    mixed: (includePreflightHistory = true) =>
      registry.detail(admin, device.id, true, true, true, true, includePreflightHistory).device,
    rows: () => sql.prepare(
      'SELECT sequence, received_at, os, version, preflight FROM report_history ORDER BY sequence DESC',
    ).all(),
  }
}

function simulateLegacyHistory(sql) {
  const legacyColumns = new Set([
    'binding', 'sequence', 'received_at', 'os', 'version',
    'feature_modules', 'policy_observation', 'desktop_build',
  ])
  for (const { name } of sql.prepare('PRAGMA table_info(report_history)').all().reverse()) {
    if (!legacyColumns.has(name)) {
      sql.exec(`ALTER TABLE report_history DROP COLUMN "${name.replaceAll('"', '""')}"`)
    }
  }
}

test('preflight history persists exactly 20 accepted reports across three platforms and omission', t => {
  const f = fixture(t)
  assert.deepEqual(f.detail().preflightHistory, [])
  const platforms = [['macos', macos], ['windows', windows], ['linux', linux]]
  const expected = []
  for (let sequence = 1; sequence <= 21; sequence++) {
    const [os, evidence] = platforms[(sequence - 1) % platforms.length]
    const preflight = sequence === 21 ? undefined : evidence
    assert.deepEqual(f.submit(sequence, os, preflight), { accepted: true })
    expected.unshift({ sequence, os, preflight, receivedAt: new Date().toISOString() })
    t.mock.timers.tick(1000)
  }
  expected.pop()
  const rows = f.rows()
  assert.deepEqual(rows.map(row => ({ ...row })), expected.map(({ sequence, os, preflight, receivedAt }) => ({
    sequence, os, version: '1.0.0', preflight: JSON.stringify(preflight ?? null), received_at: receivedAt,
  })))
  assert.throws(() => f.submit(21, 'linux', linux), { status: 409, code: 'invalid-sequence' })
  assert.throws(() => f.submit(22, 'linux', windows), { status: 400, code: 'invalid-report' })
  assert.deepEqual(f.rows(), rows)

  f.reopen()
  assert.deepEqual(f.detail(), {
    ...f.ordinary(),
    recentReports: expected.map(({ sequence, os, receivedAt }) => ({ sequence, os, version: '1.0.0', receivedAt })),
    preflightHistory: expected.map(({ sequence, preflight, receivedAt }) => ({
      sequence, preflight: preflight ? { ...preflight, receivedAt } : null,
    })),
  })
})

test('legacy SQL NULL migrates without copying the current preflight into history', t => {
  const f = fixture(t)
  f.submit(1, 'macos', macos)
  f.submit(2, 'macos', macos)
  const current = f.ordinary()
  assert.deepEqual(current.preflight, { ...macos, receivedAt: new Date(now).toISOString() })
  simulateLegacyHistory(f.sql)
  for (let restart = 0; restart < 2; restart++) {
    f.reopen()
    assert.deepEqual(f.rows().map(row => row.preflight), [null, null])
    assert.deepEqual(f.detail().preflight, current.preflight)
    assert.deepEqual(f.detail().recentReports, current.recentReports)
    assert.deepEqual(f.detail().preflightHistory, [
      { sequence: 2, preflight: null }, { sequence: 1, preflight: null },
    ])
  }

  f.sql.exec('DELETE FROM report_history WHERE sequence = 2')
  f.reopen()
  assert.throws(f.detail, unavailable)
  assert.deepEqual(f.ordinary().recentReports, current.recentReports)

  t.mock.timers.tick(1000)
  f.submit(3, 'windows', windows)
  f.reopen()
  assert.deepEqual(f.detail().preflightHistory, [
    { sequence: 3, preflight: { ...windows, receivedAt: new Date(now + 1000).toISOString() } },
    { sequence: 2, preflight: null },
    { sequence: 1, preflight: null },
  ])

  f.sql.exec('UPDATE report_history SET preflight = NULL WHERE sequence = 3')
  f.reopen()
  assert.throws(f.detail, unavailable)
  assert.deepEqual(f.ordinary().preflight, { ...windows, receivedAt: new Date(now + 1000).toISOString() })
})

test('restart restores legacy history projections and detects a missing post-migration latest row', t => {
  const f = fixture(t)
  f.submit(1, 'macos', macos)
  simulateLegacyHistory(f.sql)
  f.reopen()
  assert.deepEqual(f.detail().preflightHistory, [{ sequence: 1, preflight: null }])

  t.mock.timers.tick(1000)
  f.submit(2, 'macos', macos, { desktopBuild, policyObservation })
  const before = f.mixed()
  f.sql.exec('DELETE FROM report_history WHERE sequence = 2')
  assert.throws(f.detail, unavailable)
  f.reopen()

  assert.throws(f.detail, unavailable)
  assert.throws(() => f.mixed(), unavailable)
  const restored = f.mixed(false)
  assert.equal(Object.hasOwn(restored, 'preflightHistory'), false)
  assert.deepEqual(restored.preflight, before.preflight)
  assert.deepEqual(restored.recentReports, before.recentReports)
  assert.deepEqual(restored.desktopHistory[0], { sequence: 2, build: null })
  assert.deepEqual(restored.policyHistory[0], { sequence: 2, observation: null })

  t.mock.timers.tick(1000)
  f.submit(3, 'macos', macos)
  assert.deepEqual(f.detail().preflightHistory, [
    { sequence: 3, preflight: { ...macos, receivedAt: new Date(now + 2000).toISOString() } },
    { sequence: 2, preflight: null },
    { sequence: 1, preflight: null },
  ])
})

test('history is administrator-only and composes with existing detail options', t => {
  const f = fixture(t)
  f.submit(1, 'macos', macos, { desktopBuild, policyObservation })
  const receivedAt = new Date(now).toISOString()
  const preflightHistory = [{ sequence: 1, preflight: { ...macos, receivedAt } }]
  const mixed = f.mixed(false)
  assert.deepEqual(f.mixed(), { ...mixed, preflightHistory })
  assert.deepEqual(mixed.desktopHistory, [{ sequence: 1, build: desktopBuild }])
  assert.deepEqual(mixed.policyHistory, [{ sequence: 1, observation: policyObservation }])
  assert.equal(mixed.reportCertificate, null)
  assert.deepEqual(f.detail(), { ...f.ordinary(), preflightHistory })
  for (const member of [viewer, { ...viewer, role: 'admin' }]) {
    assert.throws(() => f.registry.detail(member, device.id, false, false, false, false, true), forbidden)
  }
  for (const response of [
    f.ordinary(), f.registry.detail(viewer, device.id),
    f.registry.list(admin, new URLSearchParams()), f.registry.list(viewer, new URLSearchParams()),
  ]) {
    assert.equal(JSON.stringify(response).includes('"preflightHistory"'), false)
  }
})

test('suspension preserves accepted history and site move clears it while retaining the replay floor', t => {
  const f = fixture(t)
  f.submit(7, 'linux', linux)
  const expected = [{ sequence: 7, preflight: { ...linux, receivedAt: new Date(now).toISOString() } }]
  const { revision } = f.detail().reportControl
  f.registry.controlReport(admin, device.id, { action: 'suspend', revision })
  f.reopen()
  assert.equal(f.detail().reportControl.suspended, true)
  assert.throws(() => f.submit(8, 'linux', linux), forbidden)
  assert.deepEqual(f.detail().preflightHistory, expected)

  f.reopen({ ...device, site: 'south' })
  const moved = f.detail()
  assert.equal(moved.lastReportAt, null)
  assert.equal(Object.hasOwn(moved, 'preflight'), false)
  assert.deepEqual(moved.recentReports, [])
  assert.deepEqual(moved.preflightHistory, [])
  assert.deepEqual(f.rows(), [])
  assert.equal(moved.reportControl.suspended, true)
  f.registry.controlReport(admin, device.id, { action: 'resume', revision: moved.reportControl.revision })
  assert.throws(() => f.submit(7, 'linux', linux), { status: 409, code: 'invalid-sequence' })
  assert.deepEqual(f.submit(8, 'linux'), { accepted: true })
  assert.deepEqual(f.detail().preflightHistory, [{ sequence: 8, preflight: null }])
})

for (const [column, value] of [
  ['received_at', '+010000-01-01T00:00:00.000Z'],
  ['os', 'unsupported'],
  ['version', ''],
]) {
  test(`opt-in rejects invalid ${column} on older null preflight reports`, t => {
    const f = fixture(t)
    f.submit(1, 'linux')
    f.submit(2, 'linux', linux)
    const ordinary = f.ordinary()
    f.sql.prepare(`UPDATE report_history SET ${column} = ? WHERE sequence = 1`).run(value)
    assert.throws(f.detail, unavailable)
    ordinary.recentReports[1][column === 'received_at' ? 'receivedAt' : column] = value
    assert.deepEqual(f.ordinary(), ordinary)
  })
}

for (const [column, value] of [['os', 'windows'], ['version', '1.0.1']]) {
  for (const origin of ['reported', 'legacy']) {
    test(`only opt-in rejects a different valid latest ${column} with ${origin} null preflight`, t => {
      const f = fixture(t)
      f.submit(1, 'linux')
      if (origin === 'legacy') {
        simulateLegacyHistory(f.sql)
        f.reopen()
      }
      assert.deepEqual(f.detail().preflightHistory, [{ sequence: 1, preflight: null }])
      const ordinary = f.ordinary()
      f.sql.prepare(`UPDATE report_history SET ${column} = ? WHERE sequence = 1`).run(value)
      assert.throws(f.detail, unavailable)
      ordinary.recentReports[0][column] = value
      assert.deepEqual(f.ordinary(), ordinary)
    })
  }
}

test('opt-in detects malformed history and latest state contradictions without affecting ordinary detail', t => {
  const f = fixture(t)
  f.submit(1, 'macos', macos)
  t.mock.timers.tick(1000)
  f.submit(2, 'macos', macos)
  const ordinary = f.ordinary()
  const update = f.sql.prepare('UPDATE report_history SET preflight = ? WHERE sequence = ?')
  for (const bad of [
    '{', '[]', JSON.stringify(windows), JSON.stringify({ ...macos, receivedAt: ordinary.lastReportAt }),
  ]) {
    update.run(bad, 1)
    assert.throws(f.detail, unavailable)
    assert.deepEqual(f.ordinary(), ordinary)
  }
  update.run(JSON.stringify(macos), 1)

  for (const bad of [null, 'null', JSON.stringify({ ...macos, input: 'granted' })]) {
    update.run(bad, 2)
    assert.throws(f.detail, unavailable)
    assert.deepEqual(f.ordinary(), ordinary)
  }
  update.run(JSON.stringify(macos), 2)
  f.sql.exec("UPDATE report_history SET received_at = '2000-01-01T00:00:00.000Z' WHERE sequence = 2")
  assert.throws(f.detail, unavailable)
  f.sql.exec('UPDATE report_history SET received_at = (SELECT received_at FROM installation) WHERE sequence = 2')
  f.sql.exec('UPDATE report_history SET sequence = 3 WHERE sequence = 2')
  assert.throws(f.detail, unavailable)
  f.sql.exec('UPDATE report_history SET sequence = 2 WHERE sequence = 3')
  assert.deepEqual(f.detail().preflightHistory.map(entry => entry.sequence), [2, 1])
})
