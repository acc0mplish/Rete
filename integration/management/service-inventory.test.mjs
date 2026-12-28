import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { createRegistry } from './registry.mjs'

const admin = { id: 'admin', role: 'admin', label: 'Admin', issuer: 'synthetic', subject: 'admin', sites: [] }
const group = 'Lab'
const groupId = site => createHash('sha256').update(JSON.stringify([site, group])).digest('hex')
const principal = {
  id: 'reader', organizationId: 'org', siteId: 'site-a', groupId: groupId('site-a'),
  permission: 'inventory:read', expiresAt: '2099-01-01T00:00:00.000Z',
}

function fixture(t, groupSize = 21) {
  const directory = mkdtempSync(join(tmpdir(), 'rete-service-inventory-'))
  const devices = [...Array.from({ length: groupSize }, (_, index) => `pc-${String(index).padStart(2, '0')}`),
    'ungrouped', 'other-site'].map((id, index) => ({
    id, name: 'Synthetic', generation: 1, site: id === 'other-site' ? 'site-b' : 'site-a',
    fingerprint: (index + 1).toString(16).padStart(64, '0'),
  }))
  const reader = { ...principal }
  const other = { ...reader, id: 'other-reader' }
  const settings = {
    db: join(directory, 'registry.sqlite'),
    organization: { id: 'org', label: 'Synthetic' },
    sites: [{ id: 'site-a', label: 'A' }, { id: 'site-b', label: 'B' }],
    members: [admin], devices, versionTargets: { linux: '2.0.0' }, serviceReaders: [reader, other],
  }
  let registry
  let db
  t.after(() => {
    db?.close()
    registry?.close()
    rmSync(directory, { recursive: true, force: true })
  })
  registry = createRegistry(settings)
  const assign = (ids, label) => registry.assign(admin, {
    targets: ids.map(id => ({ id, editVersion: registry.detail(admin, id).device.editVersion })),
    changes: { group: label },
  })
  assign(devices.slice(0, groupSize).map(({ id }) => id), group)
  assign(['other-site'], group)
  db = new DatabaseSync(settings.db)
  return {
    db, devices, reader, other, assign,
    reopen(readers = settings.serviceReaders) {
      registry.close()
      registry = null
      registry = createRegistry({ ...settings, serviceReaders: readers })
    },
    get registry() { return registry },
    list: (params, actor = principal) => registry.serviceInventory(actor, new URLSearchParams(params)),
  }
}

test('inventory uses the active site group, exact filter, and minimal version DTO', t => {
  const f = fixture(t)
  for (const [index, os, version] of [[0, 'linux', '1.9.0'], [1, 'linux', '2.0.0'], [2, 'macos', '2.0.0']]) {
    const { fingerprint, id, generation } = f.devices[index]
    f.registry.report(fingerprint, { id, generation, sequence: 1, os, version })
  }
  const id = 'pc-03'
  const { revision } = f.registry.detail(admin, id).device.reportControl
  f.registry.controlReport(admin, id, { action: 'suspend', revision })

  const first = f.list()
  assert.deepEqual(Object.keys(first).sort(), ['items', 'nextCursor', 'total'])
  assert.equal(first.total, 21)
  assert.deepEqual(first.items.map(item => item.id), f.devices.slice(0, 20).map(device => device.id))
  assert.deepEqual(first.items.slice(0, 4).map(item => item.versionState),
    ['below', 'met', 'unconfigured', 'unknown'])
  assert.deepEqual(first.items[3], {
    id, generation: 1, os: 'unknown', version: null, lastReportAt: null,
    reportSuspended: true, target: null, versionState: 'unknown',
  })
  assert.ok(first.nextCursor?.length <= 512)
  const final = f.list({ cursor: first.nextCursor })
  assert.equal(final.total, 21)
  assert.deepEqual(final.items.map(item => item.id), ['pc-20'])
  assert.equal(final.nextCursor, null)
  assert.deepEqual(f.list({ device: 'pc-00' }), { total: 1, items: [first.items[0]], nextCursor: null })
  for (const item of first.items.slice(0, 4)) {
    assert.deepEqual(f.list({ versionState: item.versionState, device: item.id }),
      { total: 1, items: [item], nextCursor: null })
  }
  for (const device of ['PC-00', 'pc', 'other-site', 'ungrouped']) {
    for (const params of [{ device }, { device, versionState: 'unknown' }]) {
      assert.deepEqual(f.list(params), { total: 0, items: [], nextCursor: null })
    }
  }
  assert.deepEqual(f.list({ device: 'pc-00', versionState: 'met' }), { total: 0, items: [], nextCursor: null })
})

test('version filter paginates matching rows and binds the full scoped snapshot', t => {
  const f = fixture(t)
  const { fingerprint, id, generation } = f.devices[21]
  const report = sequence => f.registry.report(fingerprint, { id, generation, sequence, os: 'linux', version: '2.0.0' })
  report(1)
  f.assign([id], group)
  const first = f.list({ versionState: 'unknown' })
  assert.equal(first.total, 21)
  assert.deepEqual(first.items.map(item => item.id), f.devices.slice(0, 20).map(device => device.id))
  assert.ok(first.nextCursor)
  const cursor = first.nextCursor
  const last = f.list({ cursor, versionState: 'unknown' })
  assert.deepEqual(last, { total: 21, items: [f.list({ device: 'pc-20' }).items[0]], nextCursor: null })
  assert.deepEqual(f.db.prepare('SELECT returned_count FROM service_inventory_audit ORDER BY rowid LIMIT 2')
    .all().map(row => row.returned_count), [20, 1])
  assert.deepEqual(f.list({ versionState: 'below' }), { total: 0, items: [], nextCursor: null })

  const expired = { status: 400, code: 'cursor-expired' }
  for (const params of [{ cursor }, { cursor, versionState: 'met' }, { cursor, versionState: 'unknown', device: 'pc-20' }]) {
    assert.throws(() => f.list(params), expired)
  }
  assert.throws(() => f.list({ cursor, versionState: 'unknown' }, f.other), expired)
  report(2)
  assert.throws(() => f.list({ cursor, versionState: 'unknown' }), expired)
})

test('service cursors reject changed bindings, filters, snapshots, expiry and restart', t => {
  const f = fixture(t)
  let now = Date.now()
  t.mock.method(Date, 'now', () => now)
  const expired = { status: 400, code: 'cursor-expired' }
  const cursor = () => f.list().nextCursor
  const initial = cursor()
  for (const params of [{ device: 'pc-00', cursor: initial }, { cursor: 'x'.repeat(513) }, { cursor: 'bad' }]) {
    assert.throws(() => f.list(params), expired)
  }
  assert.throws(() => f.list({ cursor: initial }, f.other), expired)
  f.assign(['pc-20'], 'Moved')
  assert.throws(() => f.list({ cursor: initial }), expired)
  f.assign(['pc-20'], group)
  const beforeReport = cursor()
  const { fingerprint, id, generation } = f.devices[20]
  f.registry.report(fingerprint, { id, generation, sequence: 1, os: 'linux', version: '2.0.0' })
  assert.throws(() => f.list({ cursor: beforeReport }), expired)
  const beforeExpiry = cursor()
  now += 5 * 60_000
  assert.throws(() => f.list({ cursor: beforeExpiry }), expired)
  const beforeRestart = cursor()
  f.reopen()
  assert.throws(() => f.list({ cursor: beforeRestart }), expired)
})

test('matching reader expires at the transaction boundary while mismatches remain denied', t => {
  const f = fixture(t)
  let now = Date.parse(principal.expiresAt) - 1
  t.mock.method(Date, 'now', () => now)
  assert.equal(f.list({ device: 'pc-00' }).total, 1)
  now += 1
  assert.throws(() => f.list(), { status: 401, code: 'unauthenticated' })
  assert.throws(() => f.list({}, { ...principal, siteId: 'site-b' }), { status: 403, code: 'denied' })
  const rows = f.db.prepare('SELECT * FROM service_inventory_audit WHERE received_at = ? ORDER BY rowid')
    .all(principal.expiresAt)
  assert.deepEqual(rows.map(row => [row.result, row.service_id, row.returned_count]), [
    ['denied', principal.id, 0], ['denied', null, 0],
  ])
})

test('query and authorization failures persist audit and audit write failure blocks reads', t => {
  const f = fixture(t)
  f.reader.groupId = groupId('site-b')
  assert.equal(f.list({ device: 'pc-00' }).total, 1)
  for (const query of ['device=', 'cursor=', 'device=a&device=b', 'device=a.b', 'extra=x']) {
    assert.throws(() => f.list(query), { status: 400, code: 'invalid-query' })
  }
  assert.throws(() => f.list({ cursor: 'malformed' }), { status: 400, code: 'cursor-expired' })
  assert.throws(() => f.list({}, { ...principal, groupId: groupId('site-b') }), { status: 403, code: 'denied' })
  f.registry.serviceDenied(null)
  f.registry.serviceDenied(principal)
  const expired = { ...principal, expiresAt: '2000-01-01T00:00:00.000Z' }
  f.reopen([expired])
  assert.throws(() => f.list({}, expired), { status: 401, code: 'unauthenticated' })
  f.reopen([])
  assert.throws(() => f.list(), { status: 403, code: 'denied' })

  const rows = f.db.prepare('SELECT * FROM service_inventory_audit ORDER BY rowid').all()
  assert.deepEqual(Object.keys(rows[0]), [
    'received_at', 'service_id', 'organization_id', 'site_id', 'group_id', 'action', 'result', 'returned_count',
  ])
  assert.deepEqual(rows.map(row => [row.result, row.service_id, row.returned_count]), [
    ['ok', 'reader', 1], ...Array.from({ length: 5 }, () => ['invalid-query', 'reader', 0]),
    ['cursor-expired', 'reader', 0], ['denied', null, 0], ['denied', null, 0],
    ['denied', 'reader', 0], ['denied', 'reader', 0], ['denied', null, 0],
  ])
  for (const row of rows) {
    assert.equal(new Date(row.received_at).toISOString(), row.received_at)
    assert.equal(row.action, 'inventory:read')
    assert.equal(row.organization_id, row.service_id === null ? null : principal.organizationId)
    assert.equal(row.site_id, row.service_id === null ? null : principal.siteId)
    assert.equal(row.group_id, row.service_id === null ? null : principal.groupId)
  }

  f.reopen([principal])
  f.db.exec(`
    CREATE TRIGGER block_inventory_audit BEFORE INSERT ON service_inventory_audit
    BEGIN SELECT RAISE(ABORT, 'synthetic audit failure'); END
  `)
  assert.throws(() => f.list())
  assert.throws(() => f.list('device='), error => error.code !== 'invalid-query')
  assert.throws(() => f.registry.serviceDenied(null))
  assert.equal(f.db.prepare('SELECT count(*) AS count FROM service_inventory_audit').get().count, rows.length)
})

test('inventory rejects invalid filter queries and fails closed when audit insertion is ignored', t => {
  const f = fixture(t)
  const invalidQueries = ['versionState=', 'versionState=Unknown', 'versionState=unknown&versionState=unknown',
    'versionState=unknown&module=terminal', 'versionState=unknown&comparison=same']
  for (const query of invalidQueries) {
    assert.throws(() => f.list(query), { status: 400, code: 'invalid-query' })
  }
  assert.deepEqual(f.db.prepare('SELECT result FROM service_inventory_audit ORDER BY rowid').all()
    .map(row => row.result), invalidQueries.map(() => 'invalid-query'))

  f.db.exec(`
    CREATE TRIGGER ignore_inventory_audit BEFORE INSERT ON service_inventory_audit
    BEGIN SELECT RAISE(IGNORE); END
  `)
  const failure = { message: 'service inventory audit insertion failed' }
  assert.throws(() => f.list({ versionState: 'below' }), failure)
  assert.throws(() => f.list({ versionState: 'unknown' }), failure)
  assert.throws(() => f.list('versionState='), failure)
  assert.throws(() => f.list({ cursor: 'bad' }), failure)
  assert.throws(() => f.list({}, { ...principal, groupId: groupId('site-b') }), failure)
  assert.throws(() => f.registry.serviceDenied(null), failure)
  assert.equal(f.db.prepare('SELECT count(*) AS count FROM service_inventory_audit').get().count, invalidQueries.length)
})

const featureQuery = { feature: 'terminal', featureStatus: 'available' }
const featureReader = { ...principal, featureFilter: true }

test('inventory feature filters require explicit opt-in from configuration and principal', t => {
  const f = fixture(t)
  const denied = { status: 403, code: 'denied' }
  for (const query of [featureQuery, 'feature=', 'featureStatus=']) {
    assert.throws(() => f.list(query), denied)
    assert.throws(() => f.list(query, featureReader), denied)
  }
  f.reopen([featureReader])
  assert.throws(() => f.list(featureQuery), denied)
  assert.throws(() => f.list(featureQuery, { ...featureReader, groupId: groupId('site-b') }), denied)

  const invalidQueries = [
    'feature=terminal', 'featureStatus=available', 'feature=&featureStatus=available',
    'feature=terminal&featureStatus=', 'feature=terminal&feature=terminal&featureStatus=available',
    'feature=terminal&featureStatus=available&featureStatus=available',
    'feature=missing&featureStatus=available', 'feature=terminal&featureStatus=Available',
    'feature=terminal&featureStatus=not-applicable',
  ]
  for (const query of invalidQueries) {
    assert.throws(() => f.list(query, featureReader), { status: 400, code: 'invalid-query' })
  }
  const rows = f.db.prepare('SELECT result, returned_count FROM service_inventory_audit ORDER BY rowid').all()
  assert.deepEqual(rows.map(row => [row.result, row.returned_count]), [
    ...Array.from({ length: 8 }, () => ['denied', 0]),
    ...invalidQueries.map(() => ['invalid-query', 0]),
  ])
})

test('inventory intersects feature, group, device and version before paginating and binds all scoped statuses', t => {
  const f = fixture(t)
  f.reopen([featureReader])
  const list = params => f.list(params, featureReader)
  const report = ({ id, fingerprint, generation }, sequence, status) => f.registry.report(fingerprint, {
    id, generation, sequence, os: 'linux', version: id === 'pc-01' ? '2.0.0' : '1.9.0',
    ...(status === undefined ? {} : { features: { profile: 'full', modules: { terminal: status } } }),
  })
  for (const device of f.devices) report(device, 1, 'available')
  f.assign(['ungrouped'], 'Other group')
  const { revision } = f.registry.detail(admin, 'pc-00').device.reportControl
  f.registry.controlReport(admin, 'pc-00', { action: 'suspend', revision })

  const first = list(featureQuery)
  assert.equal(first.total, 21)
  assert.deepEqual(first.items.map(item => item.id), f.devices.slice(0, 20).map(device => device.id))
  assert.deepEqual(first.items.map(item => item.featureReport),
    Array.from({ length: 20 }, () => ({ id: 'terminal', status: 'available' })))
  assert.equal(first.items[0].reportSuspended, true)
  assert.ok(first.nextCursor)
  const last = list({ ...featureQuery, cursor: first.nextCursor })
  assert.deepEqual(last, { total: 21, items: [list({ ...featureQuery, device: 'pc-20' }).items[0]], nextCursor: null })
  assert.equal(last.items[0].id, 'pc-20')
  assert.deepEqual(f.db.prepare('SELECT returned_count FROM service_inventory_audit ORDER BY rowid LIMIT 2')
    .all().map(row => row.returned_count), [20, 1])
  for (const device of ['other-site', 'ungrouped']) {
    assert.deepEqual(list({ ...featureQuery, device }), { total: 0, items: [], nextCursor: null })
  }
  assert.deepEqual(list({ ...featureQuery, versionState: 'met' }), {
    total: 1, items: [first.items[1]], nextCursor: null,
  })
  assert.deepEqual(list({ ...featureQuery, device: 'pc-01', versionState: 'below' }), {
    total: 0, items: [], nextCursor: null,
  })
  const base = list({ device: 'pc-00' })
  assert.equal(base.total, 1)
  assert.equal(Object.hasOwn(base.items[0], 'featureReport'), false)
  assert.deepEqual({ ...base.items[0], featureReport: first.items[0].featureReport }, first.items[0])

  const extra = f.devices[21]
  report(extra, 2)
  f.assign([extra.id], group)
  const unknown = { ...featureQuery, featureStatus: 'unknown' }
  const unknownPage = list(unknown)
  assert.equal(unknownPage.total, 1)
  assert.equal(unknownPage.items[0].id, extra.id)
  assert.deepEqual(unknownPage.items[0].featureReport, { id: 'terminal', status: 'unknown' })
  const { nextCursor: cursor } = list(featureQuery)
  assert.ok(cursor)
  for (const query of [{}, unknown, { ...featureQuery, feature: 'core.host' }]) {
    assert.throws(() => list({ ...query, cursor }), { status: 400, code: 'cursor-expired' })
  }

  // Change an excluded row's feature status independently of its version and report sequence.
  f.db.prepare(`INSERT INTO report_features (binding, sequence, features)
    SELECT binding, 2, ? FROM assignment WHERE id = ?`)
    .run(JSON.stringify({ profile: 'full', modules: { terminal: 'policy-blocked' } }), extra.id)
  assert.equal(list(featureQuery).total, 21)
  assert.throws(() => list({ ...featureQuery, cursor }), { status: 400, code: 'cursor-expired' })

  f.db.exec(`CREATE TRIGGER ignore_feature_inventory_audit BEFORE INSERT ON service_inventory_audit
    BEGIN SELECT RAISE(IGNORE); END`)
  assert.throws(() => list(featureQuery), { message: 'service inventory audit insertion failed' })
})

test('report status classifies active group bindings and intersects inventory filters', t => {
  const f = fixture(t)
  const report = ({ fingerprint, id, generation }) => f.registry.report(fingerprint, {
    id, generation, sequence: 1, os: 'linux', version: '1.9.0',
    features: { profile: 'full', modules: { terminal: 'available' } },
  })
  f.reopen([featureReader])
  f.assign(['ungrouped'], 'Other group')
  for (const index of [0, 2, 3, 21, 22]) report(f.devices[index])
  f.db.prepare('UPDATE installation SET active = 0 WHERE id = ?').run('pc-03')
  for (const id of ['pc-00', 'pc-01']) {
    const { revision } = f.registry.detail(admin, id).device.reportControl
    f.registry.controlReport(admin, id, { action: 'suspend', revision })
  }

  const list = params => f.list(params, featureReader)
  const empty = { total: 0, items: [], nextCursor: null }
  const suspended = list({ reportStatus: 'suspended' })
  assert.deepEqual(suspended, { total: 2, items: list().items.slice(0, 2), nextCursor: null })
  assert.deepEqual(suspended.items.map(row => [row.id, row.reportSuspended, row.lastReportAt !== null]), [
    ['pc-00', true, true], ['pc-01', true, false],
  ])
  const reported = list({ reportStatus: 'reported' })
  assert.deepEqual(reported, { total: 1, items: list({ device: 'pc-02' }).items, nextCursor: null })
  assert.equal(reported.items[0].reportSuspended, false)
  assert.ok(reported.items[0].lastReportAt)
  const never = list({ reportStatus: 'never' })
  assert.equal(never.total, 17)
  assert.deepEqual(never.items.map(row => [row.id, row.reportSuspended, row.lastReportAt]),
    f.devices.slice(4, 21).map(({ id }) => [id, false, null]))
  assert.equal(never.nextCursor, null)

  const intersection = { ...featureQuery, device: 'pc-00', versionState: 'below', reportStatus: 'suspended' }
  assert.deepEqual(list(intersection), {
    total: 1, items: [{ ...suspended.items[0], featureReport: { id: 'terminal', status: 'available' } }],
    nextCursor: null,
  })
  for (const changes of [
    { device: 'pc-02' }, { versionState: 'met' }, { featureStatus: 'unknown' }, { reportStatus: 'reported' },
  ]) {
    assert.deepEqual(list({ ...intersection, ...changes }), empty)
  }
  for (const device of ['pc-03', 'ungrouped', 'other-site']) {
    assert.deepEqual(list({ device, reportStatus: 'reported' }), empty)
  }
  assert.throws(() => f.list(intersection, principal), { status: 403, code: 'denied' })
})

test('report status paginates filtered results and binds the cursor to the full scoped snapshot', t => {
  const f = fixture(t, 22)
  const { fingerprint, id, generation } = f.devices[0]
  const report = sequence => f.registry.report(fingerprint, { id, generation, sequence, os: 'linux', version: '2.0.0' })
  report(1)
  const query = { reportStatus: 'never' }
  const first = f.list(query)
  assert.equal(first.total, 21)
  assert.deepEqual(first.items.map(row => row.id), f.devices.slice(1, 21).map(device => device.id))
  const cursor = first.nextCursor
  assert.ok(cursor)
  const last = f.list({ ...query, cursor })
  assert.equal(last.total, 21)
  assert.deepEqual(last.items.map(row => row.id), ['pc-21'])
  assert.equal(last.nextCursor, null)
  assert.deepEqual(f.list({ reportStatus: 'suspended' }), { total: 0, items: [], nextCursor: null })

  const expired = { status: 400, code: 'cursor-expired' }
  assert.throws(() => f.list({ cursor }), expired)
  assert.throws(() => f.list({ cursor, reportStatus: 'reported' }), expired)
  const unfiltered = f.list()
  assert.equal(unfiltered.total, 22)
  assert.ok(unfiltered.nextCursor)
  assert.throws(() => f.list({ ...query, cursor: unfiltered.nextCursor }), expired)
  assert.throws(() => f.list({ ...query, cursor }, f.other), expired)
  report(2)
  assert.throws(() => f.list({ ...query, cursor }), expired)
  assert.deepEqual(f.db.prepare('SELECT result, returned_count FROM service_inventory_audit ORDER BY rowid')
    .all().map(row => [row.result, row.returned_count]), [
    ['ok', 20], ['ok', 1], ['ok', 0], ['cursor-expired', 0], ['cursor-expired', 0],
    ['ok', 20], ['cursor-expired', 0], ['cursor-expired', 0], ['cursor-expired', 0],
  ])
})

test('report status audits invalid and unauthorized queries and fails closed on audit write failure', t => {
  const f = fixture(t)
  const query = { reportStatus: 'never' }
  const invalid = ['reportStatus=', 'reportStatus=Never', 'reportStatus=unknown', 'reportStatus=never&reportStatus=never']
  const unauthorized = { ...principal, permission: 'policy:read' }
  assert.throws(() => f.list(query, unauthorized), { status: 403, code: 'denied' })
  for (const params of invalid) {
    assert.throws(() => f.list(params), { status: 400, code: 'invalid-query' })
  }
  const audit = () => f.db.prepare(`
    SELECT service_id, organization_id, site_id, group_id, action, result, returned_count
    FROM service_inventory_audit ORDER BY rowid
  `).all().map(row => Object.values(row))
  const expected = [
    [null, null, null, null, 'inventory:read', 'denied', 0],
    ...invalid.map(() => [principal.id, principal.organizationId, principal.siteId, principal.groupId,
      'inventory:read', 'invalid-query', 0]),
  ]
  assert.deepEqual(audit(), expected)

  f.db.exec(`CREATE TRIGGER ignore_report_status_inventory_audit BEFORE INSERT ON service_inventory_audit
    BEGIN SELECT RAISE(IGNORE); END`)
  const failure = { message: 'service inventory audit insertion failed' }
  assert.throws(() => f.list(query), failure)
  assert.throws(() => f.list({ reportStatus: 'suspended' }), failure)
  assert.throws(() => f.list(invalid[0]), failure)
  assert.throws(() => f.list(query, unauthorized), failure)
  assert.deepEqual(audit(), expected)
})
