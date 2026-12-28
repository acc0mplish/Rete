import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { createRegistry } from './registry.mjs'
import { validClientQuery } from './server/http.mjs'

const now = Date.parse('2026-12-27T00:00:00.000Z')
const thirtyDays = 30 * 86_400_000
const iso = time => new Date(time).toISOString()
const ids = page => page.items.map(row => row.id)
const admin = { id: 'admin', role: 'admin', issuer: 'issuer', subject: 'a', label: 'Admin', sites: [] }
const viewer = { ...admin, id: 'viewer', role: 'viewer', subject: 'v', sites: ['north'] }
const group = createHash('sha256').update(JSON.stringify(['north', 'Lab'])).digest('hex')
const reader = {
  id: 'reader', organizationId: 'org', siteId: 'north', groupId: group,
  permission: 'inventory:read', expiresAt: iso(now + 3_600_000),
}
const invalid = { status: 400, code: 'invalid-query' }
const forbidden = { status: 403, code: 'forbidden' }
const stale = { status: 400, code: 'cursor-expired' }
const unavailable = { status: 503, code: 'unavailable' }
const desktopBuild = {
  schemaVersion: 1, os: 'linux', version: '1.2.3', profile: 'agent',
  terminalExcluded: false, microphoneExcluded: true,
}

function device(number, site = 'north') {
  return { id: `pc${number}`, name: `Desk ${number}`, site, generation: 1,
    fingerprint: number.toString(16).padStart(64, '0') }
}

function fixture(t, devices = [device(1)]) {
  t.mock.timers.enable({ apis: ['Date'], now })
  const dir = mkdtempSync(join(tmpdir(), 'rete-certificate-state-'))
  const db = join(dir, 'registry.sqlite')
  let registry
  let sql
  t.after(() => {
    sql?.close()
    registry?.close()
    rmSync(dir, { recursive: true, force: true })
  })
  function reopen(installations = devices, { beforeOpen, collectionOutages = [] } = {}) {
    registry?.close()
    registry = undefined
    beforeOpen?.()
    registry = createRegistry({
      db, devices: installations, collectionOutages, members: [admin, viewer], serviceReaders: [reader],
      organization: { id: 'org', label: 'Organization' },
      sites: [{ id: 'north', label: 'North' }, { id: 'south', label: 'South' }],
      plannedAssets: [{ id: 'planned', name: 'Desk planned', site: 'north' }],
      versionTargets: { linux: desktopBuild.version },
    })
  }
  reopen()
  sql = new DatabaseSync(db)
  const detail = id => registry.detail(admin, id).device
  return {
    sql, reopen, detail,
    list: (query = {}, member = admin) => registry.list(member, new URLSearchParams(query)),
    service: query => registry.serviceInventory(reader, new URLSearchParams(query)),
    report({ id, generation, fingerprint }, sequence, expires, build) {
      assert.deepEqual(registry.report(fingerprint, {
        id, generation, sequence, os: 'linux', version: desktopBuild.version,
        ...(build === undefined ? {} : { desktopBuild: build }),
      }, expires === undefined ? undefined : iso(expires)), { accepted: true })
    },
    group(id) {
      registry.assign(admin, { targets: [{ id, editVersion: detail(id).editVersion }], changes: { group: 'Lab' } })
    },
    suspend(id) {
      registry.controlReport(admin, id, { action: 'suspend', revision: detail(id).reportControl.revision })
    },
  }
}

test('HTTP list query grammar, member scope and service isolation', t => {
  const f = fixture(t)
  f.group('pc1')
  const ordinary = f.list()
  const service = f.service()
  assert.equal(ordinary.planned, 1)
  assert.deepEqual(ids(service), ['pc1'])
  for (const certificateState of ['expired', 'soon', 'later', 'unknown', 'missing']) {
    const query = new URLSearchParams({ certificateState })
    assert.equal(validClientQuery(query), true, certificateState)
    const page = f.list(query)
    assert.equal(page.certificateState, certificateState)
    assert.match(page.selectionCursor, /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{43}$/)
    assert.throws(() => f.list(query, viewer), forbidden)
    assert.throws(() => f.list(query, { ...viewer, role: 'admin' }), forbidden)
    assert.throws(() => f.service(query), invalid)
  }
  for (const raw of ['certificateState=', 'certificateState=Soon', 'certificateState=soon%20',
    'certificateState=other', 'certificateState=soon&certificateState=soon']) {
    const query = new URLSearchParams(raw)
    assert.equal(validClientQuery(query), false, raw)
    assert.throws(() => f.list(query), invalid, raw)
  }
  for (const page of [ordinary, f.list({}, viewer), service]) {
    assert.doesNotMatch(JSON.stringify(page), /"(certificateState|selectionCursor|reportCertificate)"/)
  }
  assert.deepEqual(f.list(), ordinary)
})

test('five states use latest accepted evidence with inclusive millisecond boundaries', t => {
  const devices = Array.from({ length: 9 }, (_, index) => device(index + 1))
  const f = fixture(t, devices)
  for (const [index, expiry] of [now - 1, now, now + 1, now + thirtyDays, now + thirtyDays + 1].entries()) {
    f.report(devices[index], 1, expiry)
  }
  f.report(devices[6], 1, now)
  f.report(devices[6], 2)
  t.mock.timers.setTime(now + 1)
  f.report(devices[7], 1, now + thirtyDays)
  f.report(devices[8], 1)
  t.mock.timers.setTime(now)

  const ordinary = f.list()
  for (const [certificateState, expected] of Object.entries({
    expired: ['pc1', 'pc2'], soon: ['pc3', 'pc4'], later: ['pc5'],
    unknown: ['pc8'], missing: ['pc6', 'pc7', 'pc9'],
  })) {
    const page = f.list({ certificateState })
    assert.equal(page.asOf, iso(now))
    assert.equal(page.certificateState, certificateState)
    assert.equal(page.planned, 0)
    assert.equal(page.total, expected.length)
    assert.deepEqual(page.items, expected.map(id => ({ ...ordinary.items.find(row => row.id === id), certificateState })))
    assert.doesNotMatch(JSON.stringify(page), /"(reportCertificate|receivedAt|expiresAt|sequence|binding|fingerprint)"/)
  }
})

test('legacy database, same-generation move and generation replacement start without evidence', t => {
  const first = device(1)
  const f = fixture(t, [first])
  f.report(first, 1)
  f.reopen([first], { beforeOpen: () => f.sql.exec('DROP TABLE report_certificate') })
  assert.equal(f.detail(first.id).lastReportAt, iso(now))
  assert.deepEqual(ids(f.list({ certificateState: 'missing' })), [first.id])
  f.report(first, 2, now)
  assert.deepEqual(ids(f.list({ certificateState: 'expired' })), [first.id])

  const moved = { ...first, site: 'south' }
  f.reopen([moved])
  assert.equal(f.detail(first.id).lastReportAt, null)
  assert.deepEqual(ids(f.list({ site: 'south', certificateState: 'missing' })), [first.id])
  assert.deepEqual(ids(f.list({ certificateState: 'expired' })), [])
  f.report(moved, 3, now)
  assert.deepEqual(ids(f.list({ site: 'south', certificateState: 'expired' })), [first.id])

  const replaced = { ...moved, generation: 2, fingerprint: device(2).fingerprint }
  f.reopen([replaced])
  assert.deepEqual(ids(f.list({ certificateState: 'missing' })), [first.id])
  assert.deepEqual(ids(f.list({ certificateState: 'expired' })), [])
  f.report(replaced, 1, now + thirtyDays + 1)
  assert.deepEqual(ids(f.list({ certificateState: 'later' })), [first.id])
})

test('corrupt current evidence fails closed only in the selected scope', t => {
  const north = device(1)
  const south = device(2, 'south')
  const f = fixture(t, [north, south])
  f.report(north, 1, now)
  f.report(south, 1, now)
  const { binding } = f.sql.prepare('SELECT binding FROM assignment WHERE id = ?').get(south.id)
  for (const [column, corrupt, valid] of [
    ['sequence', 2, 1],
    ['received_at', iso(now + 1), iso(now)],
    ['expires_at', '2026-12-27T00:00:00Z', iso(now)],
  ]) {
    const update = f.sql.prepare(`UPDATE report_certificate SET ${column} = ? WHERE binding = ?`)
    update.run(corrupt, binding)
    assert.throws(() => f.list({ certificateState: 'expired' }), unavailable, column)
    assert.throws(() => f.list({ certificateState: 'missing' }), unavailable, column)
    assert.deepEqual(ids(f.list({ site: 'north', certificateState: 'expired' })), [north.id])
    assert.deepEqual(ids(f.list()), [north.id, south.id])
    update.run(valid, binding)
  }
})

test('certificate, desktop comparison and report filters intersect before aggregation', t => {
  const devices = [device(1), device(2), device(3), device(4, 'south'), device(5)]
  const f = fixture(t, devices)
  for (const [index, installation] of devices.entries()) {
    f.report(installation, 1, now, desktopBuild)
    f.report(installation, 2, index === 1 ? now + 1_000 : now, {
      ...desktopBuild, profile: index === 2 ? 'agent' : 'controller',
    })
  }
  for (const installation of devices.slice(0, 4)) f.group(installation.id)
  f.suspend('pc1')
  const query = { site: 'north', group, q: ' desk ', os: 'linux', certificateState: 'expired',
    desktopChange: 'profile', reportMode: 'suspended', versionSource: 'desktop', versionState: 'met' }
  assert.equal(validClientQuery(new URLSearchParams(query)), true)
  const page = f.list(query)
  assert.deepEqual(ids(page), ['pc1'])
  assert.equal(page.total, 1)
  assert.equal(page.planned, 0)
  assert.deepEqual(page.versionSourceCounts, { desktop: 1, other: 0, unreported: 0 })
  assert.deepEqual(page.reportModeCounts, { accepting: 0, suspended: 1 })
  assert.equal(page.versionCounts.met, 1)

  f.reopen(devices, { collectionOutages: [{ site: 'south', lastConfirmedAt: iso(now) }] })
  t.mock.timers.tick(180_001)
  const affected = f.list({ certificateState: 'expired' })
  assert.deepEqual(ids(affected), devices.map(row => row.id))
  assert.deepEqual(affected.collection.map(outage => outage.site.id), ['south'])
  assert.deepEqual(affected.reportModeCounts, { accepting: 4, suspended: 1 })
  assert.equal(f.detail('pc3').reportState, 'delayed')
})

test('display and 100-row selection pagination share the first asOf and sorted snapshot', t => {
  const devices = Array.from({ length: 102 }, (_, index) => device(index + 1))
  const f = fixture(t, devices)
  for (const installation of devices) f.report(installation, 1, now + 1)
  const query = { certificateState: 'soon', sort: 'name', direction: 'desc', limit: '50' }
  const original = f.list(query)
  const ordered = devices.map(row => row.id).reverse()
  assert.equal(original.total, 102)
  assert.deepEqual(ids(original), ordered.slice(0, 50))
  assert.ok(original.nextCursor)
  assert.ok(original.selectionCursor)
  const collect = { ...query, limit: '100', cursor: original.selectionCursor }
  assert.throws(() => f.list({ ...query, cursor: original.selectionCursor }), stale)
  assert.throws(() => f.list({ ...collect, certificateState: 'expired' }), stale)
  assert.throws(() => f.list({ ...collect, direction: 'asc' }), stale)
  assert.throws(() => f.list(collect, viewer), forbidden)

  t.mock.timers.tick(1)
  assert.equal(f.list(query).total, 0)
  assert.equal(f.list({ ...query, certificateState: 'expired' }).total, 102)
  const nextDisplay = f.list({ ...query, cursor: original.nextCursor })
  assert.deepEqual(ids(nextDisplay), ordered.slice(50, 100))
  const first = f.list(collect)
  const last = f.list({ ...collect, cursor: first.nextCursor })
  assert.deepEqual(ids(first), ordered.slice(0, 100))
  assert.deepEqual(ids(last), ordered.slice(100))
  assert.equal(last.nextCursor, null)
  for (const page of [nextDisplay, first, last]) {
    assert.equal(page.asOf, iso(now))
    assert.equal(page.total, original.total)
    assert.equal(page.selectionCursor, original.selectionCursor)
  }

  t.mock.timers.setTime(now + 300_000)
  assert.equal(f.list(collect).asOf, iso(now))
  t.mock.timers.tick(1)
  assert.throws(() => f.list(collect), stale)
})

test('same-millisecond repeat and target membership changes expire both cursors', t => {
  const devices = [device(1), device(2), device(3)]
  const f = fixture(t, devices)
  f.report(devices[0], 1, now)
  f.report(devices[1], 1, now)
  const query = { certificateState: 'expired', limit: '1' }
  const initial = f.list(query)
  assert.ok(initial.nextCursor)
  const originalSecond = f.list({ ...query, cursor: initial.nextCursor })
  function assertExpired(page) {
    assert.ok(page.nextCursor)
    assert.ok(page.selectionCursor)
    assert.throws(() => f.list({ ...query, cursor: page.nextCursor }), stale)
    assert.throws(() => f.list({ ...query, limit: '100', cursor: page.selectionCursor }), stale)
  }

  f.report(devices[1], 2, now)
  const repeated = f.list(query)
  assert.equal(repeated.asOf, initial.asOf)
  assert.equal(repeated.total, initial.total)
  assert.ok(repeated.nextCursor)
  assert.deepEqual(f.list({ ...query, cursor: repeated.nextCursor }).items, originalSecond.items)
  assertExpired(initial)

  f.report(devices[2], 1, now)
  assert.equal(f.list(query).total, 3)
  assertExpired(repeated)
})
