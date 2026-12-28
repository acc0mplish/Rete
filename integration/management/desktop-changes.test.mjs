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
const admin = { id: 'admin', issuer: 'issuer', subject: 'a', label: 'Admin', role: 'admin', sites: [] }
const viewer = { ...admin, id: 'viewer', subject: 'v', role: 'viewer', sites: ['north'] }
const group = createHash('sha256').update(JSON.stringify(['north', 'Lab'])).digest('hex')
const reader = {
  id: 'reader', organizationId: 'org', siteId: 'north', groupId: group,
  permission: 'inventory:read', expiresAt: new Date(now + 3_600_000).toISOString(),
}
const build = {
  schemaVersion: 1, os: 'linux', version: '1.2.3', profile: 'agent',
  terminalExcluded: false, microphoneExcluded: true,
}
const changes = {
  version: { version: '1.2.3+new' },
  profile: { profile: 'controller' },
  terminal: { terminalExcluded: true },
  microphone: { microphoneExcluded: false },
}
const conditions = [...Object.keys(changes), 'incomparable']
const invalid = { status: 400, code: 'invalid-query' }
const expired = { status: 400, code: 'cursor-expired' }
const unavailable = { status: 503, code: 'unavailable' }
const ids = page => page.items.map(row => row.id)
const policy = version => ({ terminal: { version, local: 'allow', effective: 'allow' } })

function device(number, site = 'north') {
  return { id: `pc${number}`, site, name: `Desk ${number}`, generation: 1, fingerprint: number.toString(16).padStart(64, '0') }
}

function fixture(t, devices = [device(1)]) {
  t.mock.timers.enable({ apis: ['Date'], now })
  const directory = mkdtempSync(join(tmpdir(), 'rete-desktop-changes-'))
  const db = join(directory, 'registry.sqlite')
  let registry
  let sql
  t.after(() => {
    registry?.close()
    sql?.close()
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
      versionTargets: { linux: '1.2.3' },
    })
  }
  reopen()
  sql = new DatabaseSync(db)
  function report({ id, generation, fingerprint }, sequence, desktopBuild, policyObservation) {
    assert.deepEqual(registry.report(fingerprint, {
      id, generation, sequence, os: desktopBuild?.os ?? build.os, version: desktopBuild?.version ?? build.version,
      ...(desktopBuild !== undefined && { desktopBuild }),
      ...(policyObservation !== undefined && { policyObservation }),
    }), { accepted: true })
  }
  const detail = id => registry.detail(admin, id).device
  return {
    sql, reopen, report, detail,
    get registry() { return registry },
    list: (query = {}, member = admin) => registry.list(member, new URLSearchParams(query)),
    pair(installation, latest = { ...build, ...changes.version }) {
      report(installation, 1, build, policy(2))
      report(installation, 2, latest, policy(1))
    },
    suspend(id) {
      registry.controlReport(admin, id, { action: 'suspend', revision: detail(id).reportControl.revision })
    },
    group(...deviceIds) {
      const targets = deviceIds.map(id => ({ id, editVersion: detail(id).editVersion }))
      registry.assign(admin, { targets, changes: { group: 'Lab' } })
    },
  }
}

test('desktop change query grammar and administrator scope agree with the HTTP contract', t => {
  const f = fixture(t)
  f.group('pc1')
  const ordinary = f.list()
  const service = f.registry.serviceInventory(reader, new URLSearchParams())
  assert.deepEqual(ids(service), ['pc1'])
  for (const desktopChange of conditions) {
    const params = new URLSearchParams({ desktopChange })
    assert.equal(validClientQuery(params), true, desktopChange)
    assert.equal(f.list(params).desktopChange, desktopChange)
    for (const member of [viewer, { ...viewer, role: 'admin' }]) {
      assert.throws(() => f.list(params, member), { status: 403, code: 'forbidden' })
    }
    assert.throws(() => f.registry.serviceInventory(reader, params), invalid)
  }
  for (const raw of ['desktopChange=', 'desktopChange=Version', 'desktopChange=version%20',
    'desktopChange=unknown', 'desktopChange=version&desktopChange=version']) {
    const params = new URLSearchParams(raw)
    assert.equal(validClientQuery(params), false, raw)
    assert.throws(() => f.list(params), invalid, raw)
  }
  assert.deepEqual(f.list(), ordinary)
  assert.equal(ordinary.planned, 1)
  for (const response of [ordinary, f.list({}, viewer), service]) {
    assert.doesNotMatch(JSON.stringify(response), /"desktopChange"/)
  }
})

test('each build field changes independently and a row can match several conditions', t => {
  const devices = Array.from({ length: 6 }, (_, index) => device(index + 1))
  const f = fixture(t, devices)
  for (const [index, patch] of Object.values(changes).entries()) {
    f.pair(devices[index], { ...build, ...patch })
  }
  f.pair(devices[4], { ...build, ...Object.assign({}, ...Object.values(changes)) })
  f.pair(devices[5], build)
  const ordinary = f.list()
  for (const [index, desktopChange] of conditions.entries()) {
    const page = f.list({ desktopChange })
    const expected = desktopChange === 'incomparable' ? [] : [devices[index].id, 'pc5']
    assert.equal(page.desktopChange, desktopChange)
    assert.equal(page.planned, 0)
    assert.equal(page.total, expected.length)
    assert.deepEqual(page.items, expected.map(id => ({ ...ordinary.items.find(row => row.id === id), desktopChange })))
    assert.doesNotMatch(JSON.stringify(page), /"(desktopBuild|desktopHistory|desktop_build|sequence|binding)"/)
  }
  assert.deepEqual(f.registry.detail(admin, 'pc1', false, false, true).device.desktopHistory, [
    { sequence: 2, build: { ...build, ...changes.version } }, { sequence: 1, build },
  ])
})

test('comparison uses the latest two accepted reports, allows gaps, and never fills missing evidence', t => {
  const devices = Array.from({ length: 8 }, (_, index) => device(index + 1))
  const f = fixture(t, devices)
  const next = { ...build, ...changes.version }
  f.report(devices[1], 1, build)
  f.report(devices[2], 1, build)
  f.report(devices[2], 2)
  f.report(devices[3], 1)
  f.report(devices[3], 2, next)
  f.pair(devices[4], { ...next, os: 'windows', ...changes.profile })
  f.report(devices[5], 1, build)
  f.report(devices[5], 4, next)
  f.report(devices[6], 1, build)
  f.report(devices[6], 2)
  f.report(devices[6], 3, next)
  f.pair(devices[7])
  f.report(devices[7], 3, next)
  assert.deepEqual(ids(f.list({ desktopChange: 'incomparable' })), ['pc1', 'pc2', 'pc3', 'pc4', 'pc5', 'pc7'])
  assert.deepEqual(ids(f.list({ desktopChange: 'version' })), ['pc6'])
  assert.deepEqual(ids(f.list({ desktopChange: 'profile' })), [])
})

test('generation replacement and same-generation site move start a new comparison', t => {
  const first = device(1)
  const f = fixture(t, [first])
  f.pair(first)
  const replacement = { ...first, generation: 2, fingerprint: device(2).fingerprint }
  const next = { ...build, ...changes.version }
  const check = expected => {
    assert.deepEqual(ids(f.list({ desktopChange: 'version' })), expected ? ['pc1'] : [])
    assert.deepEqual(ids(f.list({ desktopChange: 'incomparable' })), expected ? [] : ['pc1'])
  }
  check(true)
  f.reopen({ installations: [replacement] })
  check(false)
  f.report(replacement, 1, build)
  check(false)
  f.report(replacement, 2, next)
  check(true)
  const moved = { ...replacement, site: 'south' }
  f.reopen({ installations: [moved] })
  assert.equal(f.detail('pc1').lastReportAt, null)
  check(false)
  f.report(moved, 3, build)
  check(false)
  f.report(moved, 4, next)
  check(true)
})

test('SQL NULL migration remains incomparable until two new builds are accepted', t => {
  const first = device(1)
  const f = fixture(t, [first])
  f.pair(first)
  f.sql.exec('ALTER TABLE report_history DROP COLUMN desktop_build')
  f.reopen()
  assert.ok(f.detail('pc1').desktopBuild)
  const query = { desktopChange: 'incomparable' }
  assert.deepEqual(ids(f.list(query)), ['pc1'])
  f.report(first, 3, build)
  assert.deepEqual(ids(f.list(query)), ['pc1'])
  f.report(first, 4, { ...build, ...changes.version })
  assert.deepEqual(ids(f.list(query)), [])
  assert.deepEqual(ids(f.list({ desktopChange: 'version' })), ['pc1'])
})

test('suspension, delay and collection outage do not erase accepted comparisons', t => {
  const devices = [device(1), device(2), device(3, 'south')]
  const f = fixture(t, devices)
  f.pair(devices[0])
  f.pair(devices[1])
  t.mock.timers.tick(180_001)
  f.pair(devices[2])
  f.reopen({ collectionOutages: [{ site: 'south', lastConfirmedAt: new Date(now).toISOString() }] })
  f.suspend('pc1')
  const page = f.list({ desktopChange: 'version' })
  assert.deepEqual(ids(page), devices.map(row => row.id))
  assert.deepEqual(page.collection.map(outage => outage.site.id), ['south'])
  assert.deepEqual(page.reportModeCounts, { accepting: 2, suspended: 1 })
  assert.equal(f.detail('pc2').reportState, 'delayed')
  assert.deepEqual(ids(f.list({ desktopChange: 'version', reportMode: 'suspended' })), ['pc1'])
})

test('selected history corruption and current build contradictions fail closed', t => {
  const first = device(1)
  const f = fixture(t, [first])
  const next = { ...build, ...changes.version }
  f.report(first, 1, build)
  f.report(first, 2, build)
  f.report(first, 3, next)
  const update = f.sql.prepare('UPDATE report_history SET desktop_build = ? WHERE sequence = ?')
  const query = { desktopChange: 'version' }
  update.run('{', 1)
  assert.deepEqual(ids(f.list(query)), ['pc1'])
  for (const [sequence, valid] of [[2, build], [3, next]]) {
    for (const corrupt of ['{', '[]', JSON.stringify({ ...valid, extra: true }),
      JSON.stringify({ ...valid, os: 'windows' }), JSON.stringify({ ...valid, version: '2.0.0' })]) {
      update.run(corrupt, sequence)
      assert.throws(() => f.list(query), unavailable)
    }
    update.run(JSON.stringify(valid), sequence)
  }
  f.sql.exec("UPDATE report_history SET feature_modules = '{}' WHERE sequence = 2")
  assert.throws(() => f.list(query), unavailable)
  f.sql.exec('UPDATE report_history SET feature_modules = NULL WHERE sequence = 2')
  for (const mismatch of ['null', JSON.stringify({ ...next, ...changes.profile })]) {
    update.run(mismatch, 3)
    assert.throws(() => f.list(query), unavailable)
  }
  update.run(JSON.stringify(next), 3)
  assert.deepEqual(ids(f.list(query)), ['pc1'])
  f.sql.exec('DELETE FROM report_history WHERE sequence = 3')
  assert.throws(() => f.list(query), unavailable)
})

test('combined filters constrain results and preserve count and cursor scope', t => {
  const devices = [device(1), device(2), device(3), device(4), device(5, 'south'), device(6)]
  const f = fixture(t, devices)
  const next = { ...build, ...changes.version }
  f.pair(devices[0])
  f.pair(devices[1])
  f.pair(devices[2], build)
  f.report(devices[3], 1, build, policy(2))
  f.report(devices[3], 2, next, policy(2))
  f.pair(devices[4])
  f.pair(devices[5])
  f.group('pc1', 'pc2', 'pc3', 'pc4')
  const query = {
    site: 'north', group, q: ' desk ', os: 'linux', assignmentGap: 'owner',
    policyReport: 'terminal:lower', desktopChange: 'version', versionSource: 'desktop',
    reportMode: 'accepting', versionState: 'met', status: 'normal', limit: '1',
  }
  assert.equal(validClientQuery(new URLSearchParams(query)), true)
  assert.equal(validClientQuery(new URLSearchParams({ ...query, feature: 'terminal', featureStatus: 'unknown' })), true)
  const page = f.list(query)
  assert.deepEqual(ids(page), ['pc1'])
  assert.equal(page.total, 2)
  assert.equal(page.planned, 0)
  assert.deepEqual(page.versionSourceCounts, { desktop: 2, other: 0, unreported: 0 })
  assert.deepEqual(page.reportModeCounts, { accepting: 2, suspended: 0 })
  assert.equal(page.versionCounts.met, 2)
  assert.equal(page.counts.normal, 2)
  const featurePage = f.list({ ...query, feature: 'terminal', featureStatus: 'unknown' })
  assert.deepEqual(ids(featurePage), ['pc1'])
  assert.equal(featurePage.featureCounts.unknown, 2)
  const cursor = page.nextCursor
  assert.ok(cursor)
  const second = f.list({ ...query, cursor })
  assert.deepEqual(ids(second), ['pc2'])
  assert.equal(second.desktopChange, 'version')
  assert.equal(second.items[0].desktopChange, 'version')
  assert.equal(second.nextCursor, null)
  assert.throws(() => f.list({ ...query, desktopChange: 'profile', cursor }), expired)
  const { desktopChange, ...ordinary } = query
  assert.throws(() => f.list({ ...ordinary, cursor }), expired)
})

test('a same-millisecond accepted report expires a cursor even when membership is unchanged', t => {
  const [first, second] = [device(1), device(2)]
  const f = fixture(t, [first, second])
  const next = { ...build, ...changes.profile }
  f.pair(first, next)
  f.pair(second, next)
  const query = { desktopChange: 'profile', limit: '1' }
  const { nextCursor: cursor } = f.list(query)
  assert.ok(cursor)
  const original = f.list({ ...query, cursor })
  assert.deepEqual(ids(original), ['pc2'])
  f.report(second, 3, build, policy(1))
  const current = f.list(query)
  assert.equal(current.total, 2)
  assert.ok(current.nextCursor)
  assert.deepEqual(f.list({ ...query, cursor: current.nextCursor }).items, original.items)
  assert.throws(() => f.list({ ...query, cursor }), expired)
})

test('desktop comparison cursor survives report freshness changes up to its expiry boundary', t => {
  const [first, second] = [device(1), device(2)]
  const f = fixture(t, [first, second])
  f.pair(first)
  f.pair(second)
  const query = { desktopChange: 'version', limit: '1' }
  const { nextCursor: cursor } = f.list(query)
  assert.ok(cursor)
  t.mock.timers.tick(5 * 60_000)
  assert.deepEqual(ids(f.list({ ...query, cursor })), ['pc2'])
  t.mock.timers.tick(1)
  assert.throws(() => f.list({ ...query, cursor }), expired)
  assert.equal(f.list(query).total, 2)
})
