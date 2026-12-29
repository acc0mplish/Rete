import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { validPreflight } from './registry/preflight.mjs'
import { createRegistry } from './registry.mjs'

const now = Date.parse('2026-12-27T00:00:00Z')
const iso = time => new Date(time).toISOString()
const admin = { id: 'admin', issuer: 'issuer', subject: 'a', label: 'Admin', role: 'admin', sites: [] }
const common = { arch: 'x64', requiredMiB: 128, space: 'enough' }
const linux = {
  legacy: { ...common, session: 'wayland', capture: 'approval-required', input: 'unknown' },
  x11: { ...common, session: 'x11', capturePath: 'x11', capture: 'available', input: 'blocked' },
  wlr: { ...common, session: 'wayland', capturePath: 'wlr', capture: 'unknown', input: 'blocked' },
  portal: { ...common, session: 'wayland', capturePath: 'portal', capture: 'approval-required', input: 'available' },
}
const windows = { ...common, install: 'system', service: 'running', tray: 'stopped', session: 'active' }
const macos = { ...common, screen: 'granted', input: 'denied' }
const invalid = { status: 400, code: 'invalid-report' }
const unavailable = { status: 503, code: 'unavailable' }

function fixture(t, count = 1) {
  t.mock.timers.enable({ apis: ['Date'], now })
  const devices = Array.from({ length: count }, (_, index) => {
    const number = String(index + 1).padStart(3, '0')
    return { id: `pc${number}`, name: `Desk ${number}`, generation: 1, site: 'north', fingerprint: number.padStart(64, '0') }
  })
  const directory = mkdtempSync(join(tmpdir(), 'rete-linux-path-'))
  const db = join(directory, 'registry.sqlite')
  let registry
  let sql
  t.after(() => {
    sql?.close()
    registry?.close()
    rmSync(directory, { recursive: true, force: true })
  })
  registry = createRegistry({
    db, devices, members: [admin], organization: { id: 'org', label: 'Organization' },
    sites: [{ id: 'north', label: 'North' }],
  })
  sql = new DatabaseSync(db)
  function report(device, sequence, preflight, extra = {}) {
    return registry.report(device.fingerprint, {
      id: device.id, generation: device.generation, sequence, os: 'linux', version: '1.0.0',
      ...(preflight === undefined ? {} : { preflight }), ...extra,
    })
  }
  const detail = id => registry.detail(admin, id, false, false, false, false, true).device
  const list = query => registry.list(admin, new URLSearchParams(query))
  return {
    devices, sql, report, detail, list,
    matches: preflightChange => list({ preflightChange }).items.map(row => row.id),
  }
}

test('preflight strictly validates Linux capturePath combinations and keeps legacy format', () => {
  for (const [os, value] of [
    ['linux', linux.legacy],
    ['linux', linux.x11],
    ['linux', linux.wlr],
    ['linux', { ...linux.wlr, capture: 'blocked', input: 'available' }],
    ['linux', linux.portal],
    ['linux', { ...common, session: 'wayland', capturePath: 'portal', capture: 'unknown', input: 'approval-required' }],
    ['windows', windows],
    ['macos', macos],
  ]) {
    assert.equal(validPreflight(os, value), true, JSON.stringify(value))
  }
  for (const [os, value] of [
    ['windows', { ...windows, capturePath: 'x11' }],
    ['macos', { ...macos, capturePath: 'portal' }],
    ['linux', { ...linux.x11, capturePath: 'portal' }],
    ['linux', { ...linux.x11, capturePath: 'wlr' }],
    ['linux', { ...linux.x11, capture: 'approval-required' }],
    ['linux', { ...linux.wlr, capture: 'approval-required' }],
    ['linux', { ...linux.wlr, input: 'approval-required' }],
    ['linux', { ...linux.wlr, capturePath: 'x11' }],
    ['linux', { ...linux.wlr, session: 'headless' }],
    ['linux', { ...linux.wlr, session: 'unknown' }],
    ['linux', { ...linux.x11, capturePath: 'X11' }],
    ['linux', { ...linux.x11, capturePath: '' }],
    ['linux', { ...linux.x11, capturePath: null }],
  ]) {
    assert.equal(validPreflight(os, value), false, JSON.stringify(value))
  }
})

test('public report path accepts Linux paths, preserves legacy format, and rejects other OS paths', t => {
  const f = fixture(t, 2)
  const [current, legacy] = f.devices
  assert.deepEqual(f.report(current, 1, linux.x11), { accepted: true })
  assert.deepEqual(f.detail(current.id).preflight, { ...linux.x11, receivedAt: iso(now) })
  assert.deepEqual(f.detail(current.id).preflightHistory, [
    { sequence: 1, preflight: { ...linux.x11, receivedAt: iso(now) } },
  ])
  assert.deepEqual(f.report(legacy, 1, linux.legacy), { accepted: true })
  assert.deepEqual(f.detail(legacy.id).preflight, { ...linux.legacy, receivedAt: iso(now) })
  for (const [sequence, os, preflight] of [
    [2, 'linux', { ...linux.x11, capturePath: 'portal' }],
    [2, 'linux', { ...linux.wlr, capture: 'approval-required' }],
    [2, 'windows', { ...windows, capturePath: 'x11' }],
    [2, 'macos', { ...macos, capturePath: 'portal' }],
  ]) {
    assert.throws(() => f.report(current, sequence, preflight, { os }), invalid, os)
  }
  assert.deepEqual(f.detail(current.id).preflight, { ...linux.x11, receivedAt: iso(now) })
})

test('Linux change filter counts path addition, replacement and removal while detail keeps evidence', t => {
  const f = fixture(t, 5)
  const [add, replace, remove, same, legacyBoth] = f.devices
  const noPath = { ...common, session: 'wayland', capture: 'unknown', input: 'blocked' }
  const portal = { ...noPath, capturePath: 'portal' }
  const pairs = [
    [add, noPath, portal],
    [replace, linux.wlr, portal],
    [remove, portal, noPath],
    [same, linux.x11, linux.x11],
    [legacyBoth, linux.legacy, linux.legacy],
  ]
  pairs.forEach(([device, first, second], index) => {
    const base = now + index * 10_000
    t.mock.timers.setTime(base)
    assert.deepEqual(f.report(device, 1, first), { accepted: true })
    t.mock.timers.setTime(base + 1000)
    assert.deepEqual(f.report(device, 2, second), { accepted: true })
  })
  assert.deepEqual(f.matches('linux'), [add.id, replace.id, remove.id])
  const page = f.list({ preflightChange: 'linux' })
  assert.equal(page.preflightChange, 'linux')
  assert.equal(JSON.stringify(page).includes('capturePath'), false)
  assert.equal(JSON.stringify(page).includes('"preflightHistory"'), false)
  const replaced = f.detail(replace.id)
  assert.deepEqual(replaced.preflight, { ...portal, receivedAt: iso(now + 11_000) })
  assert.deepEqual(replaced.preflightHistory, [
    { sequence: 2, preflight: { ...portal, receivedAt: iso(now + 11_000) } },
    { sequence: 1, preflight: { ...linux.wlr, receivedAt: iso(now + 10_000) } },
  ])
  const legacyDetail = f.detail(legacyBoth.id)
  assert.equal(Object.hasOwn(legacyDetail.preflight, 'capturePath'), false)
  assert.deepEqual(legacyDetail.preflightHistory.map(entry => Object.hasOwn(entry.preflight, 'capturePath')), [false, false])
})

test('legacy null history permits only current preflight without capturePath', t => {
  const f = fixture(t)
  const [device] = f.devices
  f.report(device, 1, linux.wlr)
  f.sql.exec("UPDATE report_history SET preflight = NULL, preflight_origin = 'legacy'")
  assert.throws(() => f.detail(device.id), unavailable)
  assert.throws(() => f.matches('linux'), unavailable)
  f.sql.prepare('UPDATE report_preflight SET preflight = ?').run(JSON.stringify(linux.legacy))
  assert.deepEqual(f.detail(device.id).preflight, { ...linux.legacy, receivedAt: iso(now) })
  assert.deepEqual(f.matches('incomparable'), [device.id])
})

test('latest preflight and stored history must agree on capturePath in both directions', t => {
  const f = fixture(t)
  const [device] = f.devices
  assert.deepEqual(f.report(device, 1, linux.x11), { accepted: true })
  const history = f.sql.prepare('UPDATE report_history SET preflight = ? WHERE sequence = 1')
  const current = f.sql.prepare('UPDATE report_preflight SET preflight = ? WHERE sequence = 1')
  const omitted = { ...linux.x11 }
  delete omitted.capturePath

  history.run(JSON.stringify(omitted))
  assert.throws(() => f.detail(device.id), unavailable)
  assert.throws(() => f.matches('linux'), unavailable)
  history.run(JSON.stringify(linux.x11))
  assert.deepEqual(f.matches('linux'), [])

  current.run(JSON.stringify(omitted))
  assert.throws(() => f.detail(device.id), unavailable)
  assert.throws(() => f.matches('linux'), unavailable)
  current.run(JSON.stringify(linux.x11))

  for (const bad of [
    { ...linux.x11, capturePath: 'portal' },
    { ...linux.x11, capturePath: 'X11' },
    { ...linux.wlr, capture: 'approval-required' },
  ]) {
    history.run(JSON.stringify(bad))
    assert.throws(() => f.detail(device.id), unavailable)
    history.run(JSON.stringify(linux.x11))
    current.run(JSON.stringify(bad))
    assert.throws(() => f.matches('linux'), unavailable)
    current.run(JSON.stringify(linux.x11))
  }

  const otherPath = { ...linux.wlr, capturePath: 'portal' }
  history.run(JSON.stringify(otherPath))
  assert.throws(() => f.detail(device.id), unavailable)
  history.run(JSON.stringify(linux.x11))
  assert.deepEqual(f.detail(device.id).preflight, { ...linux.x11, receivedAt: iso(now) })
  assert.deepEqual(f.matches('linux'), [])
})
