import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { createRegistry } from './registry.mjs'

const admin = { id: 'admin', label: 'Admin', role: 'admin', issuer: 'synthetic', subject: 'admin', sites: [] }
const device = { id: 'pc1', name: 'Synthetic', site: 's1', generation: 1, fingerprint: 'a'.repeat(64) }
const otherDevice = { ...device, id: 'pc2', site: 's2', fingerprint: 'b'.repeat(64) }
const principal = {
  id: 'reader', permission: 'report-watches:read', organizationId: 'org', siteId: 's1',
  groupId: createHash('sha256').update(JSON.stringify(['s1', 'Lab'])).digest('hex'),
  expiresAt: '2099-01-01T00:00:00.000Z',
}
const otherReader = { ...principal, id: 'other-reader' }
const inventory = { ...principal, id: 'inventory', permission: 'inventory:read' }
const now = Date.parse('2026-05-01T12:00:00.000Z')
const op = number => `12345678-abcd-4abc-8abc-${String(number).padStart(12, '0')}`
const empty = { total: 0, items: [], nextCursor: null }
const expiredCursor = { status: 400, code: 'cursor-expired' }
const invalidQuery = { status: 400, code: 'invalid-query' }

function fixture(t) {
  t.mock.timers.enable({ apis: ['Date'], now })
  const directory = mkdtempSync(join(tmpdir(), 'rete-service-watches-'))
  const settings = {
    db: join(directory, 'registry.sqlite'),
    organization: { id: 'org', label: 'Synthetic' },
    sites: [{ id: 's1', label: 'A' }, { id: 's2', label: 'B' }],
    devices: [device, otherDevice], members: [admin], serviceReaders: [principal, otherReader, inventory],
  }
  let registry
  let db
  t.after(() => {
    db?.close()
    registry?.close()
    rmSync(directory, { recursive: true, force: true })
  })
  function reopen(devices = settings.devices) {
    registry?.close()
    registry = null
    registry = createRegistry({ ...settings, devices })
  }
  reopen()
  db = new DatabaseSync(settings.db)
  return {
    db, reopen,
    assign(changes, id = device.id) {
      const { editVersion } = registry.detail(admin, id).device
      registry.assign(admin, { targets: [{ id, editVersion }], changes })
    },
    write(operationId, action = 'start', id = device.id) {
      const { reportControl } = registry.detail(admin, id).device
      return registry.reportWatch(admin, id, { operationId, action, revision: reportControl.revision })
    },
    report: sequence => registry.report(device.fingerprint, {
      id: device.id, generation: device.generation, sequence, os: 'windows', version: '1.0.0',
    }),
    read: (query, reader = principal) => registry.serviceWatches(reader, new URLSearchParams(query)),
    deny: reader => registry.serviceWatchDenied(reader),
  }
}

test('ungrouped and pre-migration watches stay private, including replay after grouping', t => {
  const f = fixture(t)
  f.write(op(1))
  f.assign({ group: 'Lab' })
  f.write(op(1))
  f.write(op(1), 'cancel')
  f.write(op(2))
  assert.deepEqual(f.read().items.map(row => row.operationId), [op(2)])
  // Restore the pre-migration schema while preserving the watch and assignment records.
  f.db.exec(`
    DROP TRIGGER revoke_watch_scope_on_assignment_change;
    DROP TRIGGER revoke_watch_scope_on_assignment_removal;
    DROP TABLE report_watch_scope;
  `)
  f.reopen()
  assert.deepEqual(f.read(), empty)
  f.write(op(2))
  assert.deepEqual(f.read(), empty)
  f.write(op(2), 'cancel')
  f.write(op(3))
  assert.deepEqual(f.read().items.map(row => row.operationId), [op(3)])
})

test('assignment metadata preserves scope while leaving or clearing the group revokes it permanently', t => {
  const f = fixture(t)
  f.assign({ group: 'Lab' })
  f.assign({ group: 'Lab' }, otherDevice.id)
  f.write(op(1))
  f.write(op(2), 'start', otherDevice.id)
  f.assign({ alias: 'Renamed', owner: 'Owner', tags: ['test'], group: 'Lab' })
  assert.deepEqual(f.read().items.map(row => row.operationId), [op(1)])
  assert.deepEqual(f.read({ operationId: op(2) }), empty)
  f.assign({ group: 'Other' })
  assert.deepEqual(f.read(), empty)
  f.assign({ group: 'Lab' })
  f.write(op(1))
  assert.deepEqual(f.read(), empty)
  f.write(op(1), 'cancel')
  f.write(op(3))
  assert.equal(f.read().total, 1)
  f.assign({ group: null })
  f.assign({ group: 'Lab' })
  assert.deepEqual(f.read(), empty)
})

for (const [change, devices] of [
  ['site movement', [{ ...device, site: 's2' }, otherDevice]],
  ['replacement', [{ ...device, generation: 2, fingerprint: 'c'.repeat(64) }, otherDevice]],
  ['retirement', [otherDevice]],
]) {
  test(`${change} removes old binding scope`, t => {
    const f = fixture(t)
    f.assign({ group: 'Lab' })
    f.write(op(1))
    f.reopen(devices)
    assert.deepEqual(f.read({ operationId: op(1) }), empty)
    assert.equal(f.db.prepare('SELECT count(*) AS count FROM report_watch_scope').get().count, 0)
    assert.equal(f.db.prepare('SELECT count(*) AS count FROM report_watch').get().count, 1)
  })
}

test('same-device history pages in descending insertion order and binds cursors to results', t => {
  const f = fixture(t)
  f.assign({ group: 'Lab' })
  for (let number = 21; number >= 1; number--) {
    f.write(op(number))
    if (number > 1) f.write(op(number), 'cancel')
  }

  const deviceFilter = { device: device.id }
  const page = f.read(deviceFilter)
  const cursor = page.nextCursor
  assert.deepEqual(Object.keys(page).sort(), ['items', 'nextCursor', 'total'])
  assert.equal(page.total, 21)
  assert.deepEqual(page.items.map(row => row.operationId), Array.from({ length: 20 }, (_, i) => op(i + 1)))
  assert.deepEqual(page.items[0], {
    id: device.id, generation: 1, operationId: op(1), state: 'waiting',
    startedAt: new Date(now).toISOString(), expiresAt: new Date(now + 900_000).toISOString(),
    finishedAt: null, sequence: null,
  })
  assert.ok(cursor?.length <= 512)
  const last = f.read({ ...deviceFilter, cursor })
  assert.equal(last.total, 21)
  assert.equal(last.nextCursor, null)
  assert.deepEqual(last.items.map(row => row.operationId), [op(21)])
  assert.deepEqual(f.read({ ...deviceFilter, operationId: op(1) }), {
    total: 1, items: [page.items[0]], nextCursor: null,
  })
  assert.deepEqual(f.read({ device: 'pc2', operationId: op(1) }), empty)
  assert.throws(() => f.read({ cursor }), expiredCursor)
  assert.throws(() => f.read({ ...deviceFilter, operationId: op(1), cursor }), expiredCursor)
  assert.throws(() => f.read({ ...deviceFilter, cursor }, otherReader), expiredCursor)
  assert.throws(() => f.read({ ...deviceFilter, cursor: cursor + 'x' }), expiredCursor)
  f.write(op(1), 'cancel')
  assert.throws(() => f.read({ ...deviceFilter, cursor }), expiredCursor)

  const nextCursor = f.read(deviceFilter).nextCursor
  t.mock.timers.setTime(now + 300_000)
  assert.throws(() => f.read({ ...deviceFilter, cursor: nextCursor }), expiredCursor)
  const beforeRestart = f.read(deviceFilter).nextCursor
  f.reopen()
  assert.throws(() => f.read({ ...deviceFilter, cursor: beforeRestart }), expiredCursor)
})

test('expiry and clock reversal project without writing the watch or transition audit', t => {
  const f = fixture(t)
  f.assign({ group: 'Lab' })
  f.write(op(1))
  assert.equal(f.read({ state: 'waiting' }).total, 1)
  assert.deepEqual(f.read({ state: 'attention' }), empty)
  t.mock.timers.setTime(now - 1)
  const [interrupted] = f.read().items
  assert.equal(interrupted.state, 'interrupted')
  assert.equal(interrupted.finishedAt, interrupted.startedAt)
  assert.deepEqual(f.read({ state: 'interrupted' }).items, [interrupted])
  assert.deepEqual(f.read({ state: 'attention' }).items, [interrupted])
  t.mock.timers.setTime(now + 899_999)
  assert.equal(f.read({ state: 'waiting' }).total, 1)
  assert.deepEqual(f.read({ state: 'expired' }), empty)
  t.mock.timers.setTime(now + 900_000)
  const [expired] = f.read().items
  assert.equal(expired.state, 'expired')
  assert.equal(expired.finishedAt, expired.expiresAt)
  assert.deepEqual(f.read({ state: 'expired' }).items, [expired])
  assert.deepEqual(f.read({ state: 'attention' }).items, [expired])
  assert.deepEqual(f.read({ state: 'waiting' }), empty)
  assert.equal(f.db.prepare('SELECT state FROM report_watch').get().state, 'waiting')
  assert.deepEqual(f.db.prepare('SELECT state FROM report_watch_audit').all().map(row => row.state), ['waiting'])
})

test('state filters scope results and paginate 20+1 with cursors bound to the full projection', t => {
  const f = fixture(t)
  f.assign({ group: 'Lab' })
  f.assign({ group: 'Lab' }, otherDevice.id)
  f.write(op(24), 'start', otherDevice.id)
  f.write(op(24), 'cancel', otherDevice.id)
  for (let number = 21; number >= 1; number--) {
    f.write(op(number))
    f.write(op(number), 'cancel')
  }
  f.write(op(22))
  t.mock.timers.setTime(now + 1)
  f.report(1)
  f.write(op(23))

  const query = { device: device.id, state: 'cancelled' }
  const page = f.read(query)
  assert.deepEqual(Object.keys(page).sort(), ['items', 'nextCursor', 'total'])
  assert.equal(page.total, 21)
  assert.deepEqual(page.items.map(row => row.operationId), Array.from({ length: 20 }, (_, i) => op(i + 1)))
  assert.ok(page.items.every(row => row.state === 'cancelled'))
  const cursor = page.nextCursor
  assert.ok(cursor)
  const last = f.read({ ...query, cursor })
  assert.deepEqual(last, { total: 21, items: f.read({ ...query, operationId: op(21) }).items, nextCursor: null })
  assert.deepEqual(last.items.map(row => row.operationId), [op(21)])
  assert.equal(f.read({ state: 'attention' }).total, 21)
  assert.deepEqual(f.read({ ...query, operationId: op(22) }), empty)
  assert.deepEqual(f.read({ state: 'cancelled', operationId: op(24) }), empty)
  assert.deepEqual(f.read({ device: device.id, operationId: op(22), state: 'received' })
    .items.map(row => [row.operationId, row.state]), [[op(22), 'received']])
  assert.throws(() => f.read({ ...query, state: 'attention', cursor }), expiredCursor)
  assert.throws(() => f.read({ device: device.id, cursor }), expiredCursor)
  assert.throws(() => f.read({ ...query, cursor }, inventory), { status: 403, code: 'denied' })

  t.mock.timers.setTime(now + 900_000)
  const beforeExpiry = f.read(query).nextCursor
  assert.ok(beforeExpiry)
  t.mock.timers.setTime(now + 900_001)
  assert.throws(() => f.read({ ...query, cursor: beforeExpiry }), expiredCursor)
  assert.equal(f.read(query).total, 21)
  assert.equal(f.read({ state: 'attention' }).total, 22)
})

test('service errors persist in the service audit and audit failures block results', t => {
  const f = fixture(t)
  f.assign({ group: 'Lab' })
  f.write(op(1))
  assert.equal(f.read().total, 1)
  for (const query of ['device=', 'cursor=', 'device=pc1&device=pc2', 'operationId=INVALID',
    `operationId=${op(1)}&operationId=${op(2)}`, 'extra=x', 'state=', 'state=waiting&state=waiting',
    'state=WAITING', 'state=suspended', 'state=busy']) {
    assert.throws(() => f.read(query), invalidQuery)
  }
  assert.throws(() => f.read('cursor=bad'), expiredCursor)
  assert.throws(() => f.read({}, inventory), { status: 403, code: 'denied' })
  f.deny(null)
  f.deny(principal)
  t.mock.timers.setTime(Date.parse(principal.expiresAt))
  assert.throws(() => f.read(), { status: 401, code: 'unauthenticated' })
  t.mock.timers.setTime(now)
  const audit = () => f.db.prepare('SELECT * FROM service_watch_audit ORDER BY rowid').all()
  const before = audit()
  assert.deepEqual(Object.keys(before[0]), [
    'received_at', 'service_id', 'organization_id', 'site_id', 'group_id', 'action', 'result', 'returned_count',
  ])
  assert.deepEqual(before.map(row => [row.result, row.service_id, row.returned_count]), [
    ['ok', principal.id, 1],
    ...Array.from({ length: 11 }, () => ['invalid-query', principal.id, 0]),
    ['cursor-expired', principal.id, 0],
    ['denied', null, 0], ['denied', null, 0],
    ['denied', principal.id, 0], ['denied', principal.id, 0],
  ])
  assert.ok(before.every(row => row.action === principal.permission))
  f.db.exec(`
    CREATE TRIGGER block_service_watch_audit BEFORE INSERT ON service_watch_audit
    BEGIN SELECT RAISE(ABORT, 'synthetic service audit failure'); END;
  `)
  assert.throws(() => f.read(), /synthetic service audit failure/)
  assert.throws(() => f.read('device='), /synthetic service audit failure/)
  assert.throws(() => f.deny(null), /synthetic service audit failure/)
  assert.deepEqual(audit(), before)
})

test('watch creation rolls back its service scope if transition audit fails', t => {
  const f = fixture(t)
  f.assign({ group: 'Lab' })
  f.db.exec(`
    CREATE TRIGGER block_transition_audit BEFORE INSERT ON report_watch_audit
    BEGIN SELECT RAISE(ABORT, 'synthetic transition audit failure'); END;
  `)
  assert.throws(() => f.write(op(1)), /synthetic transition audit failure/)
  assert.deepEqual(f.read(), empty)
  assert.equal(f.db.prepare('SELECT count(*) AS count FROM report_watch_scope').get().count, 0)
  f.db.exec('DROP TRIGGER block_transition_audit')
  f.write(op(1))
  assert.equal(f.read().total, 1)
})
