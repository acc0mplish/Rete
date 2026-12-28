import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { createRegistry } from './registry.mjs'
import { validClientQuery } from './server/http.mjs'

const now = Date.parse('2026-12-27T00:00:00Z')
const iso = time => new Date(time).toISOString()
const admin = { id: 'admin', issuer: 'issuer', subject: 'a', label: 'Admin', role: 'admin', sites: [] }
const viewer = { ...admin, id: 'viewer', subject: 'v', role: 'viewer', sites: ['north'] }
const reader = {
  id: 'reader', organizationId: 'org', siteId: 'north',
  groupId: createHash('sha256').update(JSON.stringify(['north', 'Lab'])).digest('hex'),
  permission: 'inventory:read', expiresAt: iso(now + 3_600_000),
}
const common = { arch: 'x64', requiredMiB: 128, space: 'enough' }
const windows = { ...common, install: 'system', service: 'running', tray: 'stopped', session: 'active' }
const macos = { ...common, screen: 'granted', input: 'denied' }
const linux = { ...common, session: 'wayland', capture: 'approval-required', input: 'unknown' }
const restarted = { ...macos, input: 'restart-required' }
const larger = { ...linux, requiredMiB: 256 }
const conditions = ['space', 'windows', 'macos', 'linux', 'restart', 'incomparable']
const invalid = { status: 400, code: 'invalid-query' }
const forbidden = { status: 403, code: 'forbidden' }
const stale = { status: 400, code: 'cursor-expired' }
const unavailable = { status: 503, code: 'unavailable' }
const ids = page => page.items.map(row => row.id)

function fixture(t, count = 1) {
  t.mock.timers.enable({ apis: ['Date'], now })
  const devices = Array.from({ length: count }, (_, index) => {
    const number = String(index + 1).padStart(3, '0')
    return { id: `pc${number}`, name: `Desk ${number}`, generation: 1, site: 'north', fingerprint: number.padStart(64, '0') }
  })
  const directory = mkdtempSync(join(tmpdir(), 'rete-preflight-changes-'))
  const db = join(directory, 'registry.sqlite')
  let registry
  let sql
  t.after(() => {
    sql?.close()
    registry?.close()
    rmSync(directory, { recursive: true, force: true })
  })

  function reopen({ installations = devices, collectionOutages = [] } = {}) {
    registry?.close()
    registry = undefined
    registry = createRegistry({
      db, devices: installations, collectionOutages, members: [admin, viewer], serviceReaders: [reader],
      organization: { id: 'org', label: 'Organization' },
      sites: [{ id: 'north', label: 'North' }, { id: 'south', label: 'South' }],
      plannedAssets: [{ id: 'planned', name: 'Desk planned', site: 'north' }],
    })
  }
  reopen()
  sql = new DatabaseSync(db)

  function report({ id, generation, fingerprint }, sequence, os, preflight, options = {}) {
    const { version = '1.0.0', expiresAt } = options
    const desktopBuild = {
      schemaVersion: 1, os, version, profile: 'agent', terminalExcluded: false, microphoneExcluded: true,
    }
    assert.deepEqual(registry.report(fingerprint, {
      id, generation, sequence, os, version, desktopBuild,
      ...(preflight === undefined ? {} : { preflight }),
    }, expiresAt), { accepted: true })
  }

  const detail = id => registry.detail(admin, id, false, false, false, false, true).device
  const list = (query, member = admin) => registry.list(member, new URLSearchParams(query))
  return {
    devices, sql, reopen, report, detail, list,
    matches: preflightChange => ids(list({ preflightChange })),
    service: query => registry.serviceInventory(reader, new URLSearchParams(query)),
    group(id) {
      registry.assign(admin, { targets: [{ id, editVersion: detail(id).editVersion }], changes: { group: 'Lab' } })
    },
    suspend(id) {
      registry.controlReport(admin, id, { action: 'suspend', revision: detail(id).reportControl.revision })
    },
  }
}

test('preflight query grammar, administrator scope, and omitted response fields', t => {
  const f = fixture(t)
  const [first] = f.devices
  f.group(first.id)
  const ordinary = f.list()
  const service = f.service()
  assert.equal(ordinary.planned, 1)
  assert.deepEqual(ids(service), [first.id])
  for (const preflightChange of conditions) {
    const params = new URLSearchParams({ preflightChange })
    assert.equal(validClientQuery(params), true, preflightChange)
    const page = f.list(params)
    assert.equal(page.preflightChange, preflightChange)
    assert.equal(page.planned, 0)
    assert.ok(page.selectionCursor)
    for (const member of [viewer, { ...viewer, role: 'admin' }]) {
      assert.throws(() => f.list(params, member), forbidden)
    }
    assert.throws(() => f.service(params), invalid)
  }
  for (const raw of ['preflightChange=', 'preflightChange=Space', 'preflightChange=space%20',
    'preflightChange=unknown', 'preflightChange=space&preflightChange=space']) {
    const params = new URLSearchParams(raw)
    assert.equal(validClientQuery(params), false, raw)
    assert.throws(() => f.list(params), invalid, raw)
  }
  assert.equal(validClientQuery(new URLSearchParams('desktopChange=version&limit=1')), true)
  assert.deepEqual(f.list(), ordinary)
  for (const page of [ordinary, f.list({}, viewer), service]) {
    assert.doesNotMatch(JSON.stringify(page), /"(preflightChange|selectionCursor)"/)
  }
})

test('matches each comparison field, simultaneous changes, and both macOS restart fields', t => {
  const cases = [
    ['windows', windows, { service: 'stopped' }, ['windows']],
    ['windows', windows, { tray: 'running' }, ['windows']],
    ['windows', windows, { session: 'signed-out' }, ['windows']],
    ['windows', { ...windows, install: 'unknown', service: 'unknown' }, { install: 'system' }, ['windows']],
    ['macos', macos, { screen: 'restart-required', space: 'insufficient' }, ['space', 'macos', 'restart']],
    ['macos', macos, { input: 'restart-required' }, ['macos', 'restart']],
    ['macos', restarted, { input: 'granted' }, ['macos']],
    ['linux', linux, { session: 'x11', capture: 'unknown' }, ['linux']],
    ['linux', linux, { capture: 'blocked' }, ['linux']],
    ['linux', linux, { input: 'available' }, ['linux']],
    ['linux', linux, { requiredMiB: 256 }, ['space']],
    ['linux', linux, { arch: 'arm64' }, []],
    ['linux', linux, {}, []],
    ['linux', { ...linux, capture: 'unknown' }, { session: 'x11' }, ['linux']],
  ]
  const f = fixture(t, cases.length)
  cases.forEach(([os, previous, patch], index) => {
    f.report(f.devices[index], 1, os, previous)
    f.report(f.devices[index], 2, os, { ...previous, ...patch }, { version: '1.0.1' })
  })
  const ordinary = f.list()
  for (const preflightChange of conditions) {
    const page = f.list({ preflightChange })
    const expectedIds = new Set(f.devices.filter((_, index) => cases[index][3].includes(preflightChange))
      .map(row => row.id))
    const expected = ordinary.items.filter(row => expectedIds.has(row.id))
    assert.equal(page.preflightChange, preflightChange)
    assert.equal(page.total, expected.length)
    assert.deepEqual(page.items, expected.map(row => ({ ...row, preflightChange })))
    assert.doesNotMatch(JSON.stringify(page), /"(preflight|preflightHistory|requiredMiB|sequence|binding)"/)
  }
})

test('only the latest two consecutive same-OS reports with forward or equal time are comparable', t => {
  const f = fixture(t, 8)
  const [, first, latestOmitted, previousOmitted, switched, gap, reversed, unchanged] = f.devices
  f.report(first, 1, 'macos', restarted)
  f.report(latestOmitted, 1, 'linux', linux)
  f.report(latestOmitted, 2, 'linux')
  f.report(previousOmitted, 1, 'macos', macos)
  f.report(previousOmitted, 2, 'macos')
  f.report(previousOmitted, 3, 'macos', restarted)
  f.report(switched, 1, 'macos', macos)
  f.report(switched, 2, 'linux', larger)
  f.report(gap, 1, 'linux', linux)
  f.report(gap, 3, 'linux', larger)
  f.report(unchanged, 1, 'linux', linux)
  f.report(unchanged, 2, 'linux', larger)
  f.report(unchanged, 3, 'linux', larger)
  t.mock.timers.tick(1000)
  f.report(reversed, 1, 'linux', linux)
  t.mock.timers.setTime(now)
  f.report(reversed, 2, 'linux', larger)
  assert.deepEqual(f.matches('incomparable'), f.devices.slice(0, 7).map(row => row.id))
  assert.deepEqual(f.matches('restart'), [first.id, previousOmitted.id])
  for (const condition of ['space', 'linux', 'macos']) assert.deepEqual(f.matches(condition), [])
})

test('legacy SQL NULL leaves comparison unavailable while current macOS restart remains searchable', t => {
  const f = fixture(t)
  const [first] = f.devices
  f.report(first, 1, 'macos', macos)
  f.report(first, 2, 'macos', restarted)
  f.sql.exec(`
    ALTER TABLE report_history DROP COLUMN preflight_origin;
    ALTER TABLE report_history DROP COLUMN preflight;
  `)
  f.reopen()
  assert.deepEqual(f.detail(first.id).preflightHistory, [
    { sequence: 2, preflight: null }, { sequence: 1, preflight: null },
  ])
  assert.deepEqual(f.matches('incomparable'), [first.id])
  assert.deepEqual(f.matches('restart'), [first.id])
  assert.deepEqual(f.matches('macos'), [])
  f.report(first, 3, 'macos', macos)
  assert.deepEqual(f.matches('incomparable'), [first.id])
  assert.deepEqual(f.matches('restart'), [])
  f.report(first, 4, 'macos', restarted)
  assert.deepEqual(f.matches('incomparable'), [])
  assert.deepEqual(f.matches('macos'), [first.id])
  assert.deepEqual(f.matches('restart'), [first.id])
})

test('delay, suspension and collection outage preserve evidence, site move clears it', t => {
  const f = fixture(t, 3)
  const [suspended, delayed, third] = f.devices
  const outage = { ...third, site: 'south' }
  f.reopen({ installations: [suspended, delayed, outage] })
  for (const device of [suspended, delayed]) {
    f.report(device, 1, 'linux', linux)
    f.report(device, 2, 'linux', larger)
  }
  t.mock.timers.tick(180_001)
  f.report(outage, 1, 'linux', linux)
  f.report(outage, 2, 'linux', larger)
  const collectionOutages = [{ site: 'south', lastConfirmedAt: iso(now) }]
  f.reopen({ installations: [suspended, delayed, outage], collectionOutages })
  f.suspend(suspended.id)
  const page = f.list({ preflightChange: 'space' })
  assert.deepEqual(ids(page), [suspended.id, delayed.id, outage.id])
  assert.equal(f.detail(delayed.id).reportState, 'delayed')
  assert.deepEqual(page.collection.map(entry => entry.site.id), ['south'])
  assert.deepEqual(page.reportModeCounts, { accepting: 2, suspended: 1 })
  assert.deepEqual(ids(f.list({ preflightChange: 'space', reportMode: 'suspended' })), [suspended.id])

  const moved = { ...delayed, site: 'south' }
  f.reopen({ installations: [suspended, moved, outage] })
  assert.deepEqual(f.matches('incomparable'), [moved.id])
  assert.deepEqual(f.detail(moved.id).preflightHistory, [])
  f.report(moved, 3, 'linux', linux)
  assert.deepEqual(f.matches('incomparable'), [moved.id])
  f.report(moved, 4, 'linux', larger)
  assert.deepEqual(f.matches('incomparable'), [])
  assert.deepEqual(f.matches('space'), [suspended.id, moved.id, outage.id])
})

test('selected corruption fails closed while corruption outside the comparison window is ignored', t => {
  const f = fixture(t)
  const [first] = f.devices
  f.report(first, 1, 'linux', linux)
  f.report(first, 2, 'linux', linux)
  f.report(first, 3, 'linux', larger)
  const update = f.sql.prepare('UPDATE report_history SET preflight = ? WHERE sequence = ?')
  update.run('{', 1)
  assert.deepEqual(f.matches('space'), [first.id])
  for (const [sequence, valid] of [[2, linux], [3, larger]]) {
    for (const bad of ['{', '[]', JSON.stringify(windows)]) {
      update.run(bad, sequence)
      assert.throws(() => f.matches('incomparable'), unavailable)
    }
    update.run(JSON.stringify(valid), sequence)
  }
  for (const bad of [null, 'null', JSON.stringify(linux)]) {
    update.run(bad, 3)
    assert.throws(() => f.matches('restart'), unavailable)
  }
  update.run(JSON.stringify(larger), 3)
  for (const [column, bad, valid] of [
    ['os', 'windows', 'linux'], ['version', '1.0.1', '1.0.0'],
    ['received_at', iso(now - 1000), iso(now)], ['sequence', 4, 3],
  ]) {
    const change = f.sql.prepare(`UPDATE report_history SET ${column} = ? WHERE ${column} = ? AND sequence >= 3`)
    change.run(bad, valid)
    assert.throws(() => f.matches('space'), unavailable, column)
    change.run(valid, bad)
  }
  f.sql.exec('DELETE FROM report_history WHERE sequence = 3')
  assert.throws(() => f.matches('space'), unavailable)
})

test('desktop, site, group, search and OS filters intersect before aggregation', t => {
  const f = fixture(t, 5)
  const [match, noDesktopChange, noPreflightChange, noGroup, remote] = f.devices
  f.reopen({ installations: [match, noDesktopChange, noPreflightChange, noGroup, { ...remote, site: 'south' }] })
  for (const device of f.devices) {
    f.report(device, 1, 'linux', linux)
    f.report(device, 2, 'linux', device === noPreflightChange ? linux : larger, {
      version: device === noDesktopChange ? '1.0.0' : '1.0.1',
    })
    if (device !== noGroup) f.group(device.id)
  }
  const query = {
    site: 'north', group: reader.groupId, q: ' desk ', os: 'linux',
    preflightChange: 'space', desktopChange: 'version', status: 'normal',
  }
  assert.equal(validClientQuery(new URLSearchParams(query)), true)
  const page = f.list(query)
  assert.deepEqual(ids(page), [match.id])
  assert.equal(page.total, 1)
  assert.equal(page.planned, 0)
  assert.equal(page.counts.normal, 1)
  assert.deepEqual(page.reportModeCounts, { accepting: 1, suspended: 0 })
})

for (const certificateState of [undefined, 'soon']) {
  test(`display and selection cursors pin preflight evidence ${certificateState ? 'with' : 'without'} certificateState`, t => {
    const f = fixture(t, 102)
    const expiresAt = iso(now + 1)
    for (const device of f.devices) {
      f.report(device, 1, 'linux', linux, { expiresAt })
      f.report(device, 2, 'linux', larger, { expiresAt })
    }
    const query = {
      preflightChange: 'space', sort: 'name', direction: 'desc', limit: '50',
      ...(certificateState && { certificateState }),
    }
    const ordered = f.devices.map(row => row.id).reverse()
    const original = f.list(query)
    assert.equal(original.total, 102)
    assert.deepEqual(ids(original), ordered.slice(0, 50))
    assert.ok(original.nextCursor)
    assert.ok(original.selectionCursor)
    const collect = { ...query, limit: '100', cursor: original.selectionCursor }
    const display = { ...query, cursor: original.nextCursor }
    assert.throws(() => f.list({ ...query, cursor: original.selectionCursor }), stale)
    assert.throws(() => f.list({ ...collect, preflightChange: 'linux' }), stale)
    const { preflightChange, ...omitted } = collect
    assert.throws(() => f.list(omitted), stale)
    assert.throws(() => f.list(collect, viewer), forbidden)

    if (certificateState) {
      t.mock.timers.tick(1)
      assert.equal(f.list(query).total, 0)
      assert.throws(() => f.list({ ...collect, certificateState: 'expired' }), stale)
    }
    const next = f.list(display)
    const selection = f.list(collect)
    assert.ok(selection.nextCursor)
    const tail = f.list({ ...collect, cursor: selection.nextCursor })
    assert.deepEqual(ids(next), ordered.slice(50, 100))
    assert.deepEqual([...ids(selection), ...ids(tail)], ordered)
    assert.equal(tail.nextCursor, null)
    for (const page of [next, selection, tail]) {
      assert.equal(page.selectionCursor, original.selectionCursor)
      assert.equal(page.total, original.total)
      if (certificateState) assert.equal(page.asOf, iso(now))
    }

    t.mock.timers.setTime(now)
    const changed = f.devices[0]
    f.report(changed, 3, 'linux', linux, { expiresAt })
    assert.equal(f.list(query).total, 102)
    assert.throws(() => f.list(display), stale)
    assert.throws(() => f.list(collect), stale)
    assert.throws(() => f.list({ ...collect, cursor: selection.nextCursor }), stale)
  })
}
