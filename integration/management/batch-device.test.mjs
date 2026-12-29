import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { createRegistry } from './registry.mjs'
import { actorHash } from './registry/receipts.mjs'

const admin = { id: 'admin', label: 'Admin', role: 'admin', issuer: 'issuer', subject: 'a', sites: [] }
const other = { ...admin, id: 'other', subject: 'b' }
const devices = ['a', 'b', 'c'].map(letter => ({
  id: 'pc-' + letter, name: 'PC ' + letter, site: 's1', generation: 1, fingerprint: letter.repeat(64),
}))
const [a, b, c] = devices
const now = Date.parse('2026-05-01T12:00:00.000Z')
const iso = offset => new Date(now + offset).toISOString()
const missing = { status: 404, code: 'not-found' }

function fixture(t) {
  t.mock.timers.enable({ apis: ['Date'], now })
  const directory = mkdtempSync(join(tmpdir(), 'rete-batch-device-'))
  const db = join(directory, 'registry.sqlite')
  const inspect = new DatabaseSync(db, { enableForeignKeyConstraints: false })
  let registry
  t.after(() => {
    registry?.close()
    inspect.close()
    rmSync(directory, { recursive: true, force: true })
  })
  function open(overrides = {}) {
    registry?.close()
    registry = undefined
    registry = createRegistry({
      db, devices, members: [admin, other], sites: [{ id: 's1', label: 'Seoul' }, { id: 's2', label: 'Busan' }],
      organization: { id: 'org', label: 'Fleet' }, ...overrides,
    })
    return registry
  }
  function rows(table) {
    const query = inspect.prepare(`SELECT * FROM ${table} ORDER BY rowid`)
    query.setReadBigInts(true)
    return query.all().map(row => ({ ...row }))
  }
  open()
  return {
    open, inspect, rows,
    time: offset => t.mock.timers.setTime(now + offset),
    start(selected = [a, b], member = admin) {
      return registry.startWatchBatch(member, {
        operationId: randomUUID(), targets: selected.map(({ id }) => ({
          id, editVersion: registry.detail(member, id).device.editVersion,
        })),
      })
    },
    read: (page, device = a, member = admin) => registry.batchDevice(member,
      new URLSearchParams({ operation: page.operationId, device: device.id })),
    control(device, action) {
      const { revision } = registry.detail(admin, device.id).device.reportControl
      return registry.controlReport(admin, device.id, { action, revision })
    },
    report(device, sequence) {
      return registry.report(device.fingerprint, { id: device.id, generation: 1, sequence, os: 'linux', version: '1.0.0' })
    },
    audit: () => rows('report_watch_device_audit'),
    snapshot: () => ['report_watch', 'report_watch_audit', 'report_watch_batch_audit', 'report_watch_device_audit'].map(rows),
  }
}

test('detail keeps the batch identity and first reception while showing the latest report and age boundaries', t => {
  const f = fixture(t)
  const { items: [item], ...identity } = f.start()
  assert.deepEqual(f.read(identity), {
    ...identity, item, asOf: iso(0), status: 'never-reported', lastReportAt: null, lastSequence: null,
  })
  f.time(5)
  f.report(a, 2)
  const received = { ...item, state: 'received', finishedAt: iso(5), sequence: 2 }
  assert.deepEqual(f.read(identity), {
    ...identity, item: received, asOf: iso(5), status: 'normal', lastReportAt: iso(5), lastSequence: 2,
  })
  f.time(10)
  f.report(a, 3)
  for (const [age, status] of [[-1, 'pending'], [180_000, 'normal'], [180_001, 'delayed'],
    [900_000, 'delayed'], [900_001, 'long-unreported']]) {
    f.time(10 + age)
    assert.deepEqual(f.read(identity), {
      ...identity, item: received, asOf: iso(10 + age), status, lastReportAt: iso(10), lastSequence: 3,
    })
  }
  assert.equal(f.rows('report_watch_batch_audit').length, 1)
  assert.deepEqual(f.audit().map(({ operation_id, actor_hash, id, generation, recorded_at }) =>
    [operation_id, actor_hash, id, generation, recorded_at]),
  [0, 5, 9, 180_010, 180_011, 900_010, 900_011].map(offset =>
    [identity.operationId, actorHash(admin), a.id, 1n, iso(offset)]))
  const reopened = f.open()
  assert.notEqual(reopened.me(admin).scopeRevision, identity.scopeRevision)
  assert.deepEqual(f.read(identity), {
    ...identity, scopeRevision: reopened.me(admin).scopeRevision, item: received,
    asOf: iso(900_011), status: 'long-unreported', lastReportAt: iso(10), lastSequence: 3,
  })
})

test('detail settles only its original watch and keeps exclusions even when the other actor has a watch', t => {
  const f = fixture(t)
  const foreign = f.start([c], other)
  f.control(b, 'suspend')
  const page = f.start(devices)
  assert.deepEqual(page.items.map(item => item.state), ['waiting', 'suspended', 'busy'])
  f.control(b, 'resume')
  const newer = f.start([b], other)
  f.time(900_000)
  const before = f.rows('report_watch')
  assert.deepEqual(f.read(page, b).item, page.items[1])
  assert.deepEqual(f.read(page, c).item, page.items[2])
  assert.deepEqual(f.rows('report_watch'), before)
  assert.deepEqual(f.read(page).item, { ...page.items[0], state: 'expired', finishedAt: iso(900_000) })
  assert.deepEqual(f.rows('report_watch').filter(row => row.operation_id !== page.items[0].watchId),
    before.filter(row => row.operation_id !== page.items[0].watchId))
  assert.throws(() => f.read(foreign, c), missing)
  assert.throws(() => f.read(newer, b), missing)
  assert.equal(f.rows('report_watch_batch_audit').length, 3)
  assert.equal(f.audit().length, 3)
})

test('detail handles clock reversal and gives suspension priority over both outage sources', t => {
  const f = fixture(t)
  const page = f.start()
  f.time(-1)
  assert.deepEqual(f.read(page).item, { ...page.items[0], state: 'interrupted', finishedAt: iso(0) })
  f.time(1)
  f.report(a, 4)
  const outage = [{ site: a.site, lastConfirmedAt: null }]
  f.open({ collectionOutages: outage })
  assert.equal(f.read(page).status, 'outage')
  f.inspect.exec("UPDATE site_review_outage SET active = 0 WHERE site = 's1'")
  assert.equal(f.read(page).status, 'outage')
  f.open()
  f.inspect.exec("UPDATE site_review_outage SET active = 1 WHERE site = 's1'")
  assert.equal(f.read(page).status, 'outage')
  f.time(0)
  const unavailable = f.read(page)
  assert.deepEqual([unavailable.status, unavailable.lastReportAt, unavailable.lastSequence], ['outage', iso(1), 4])
  f.time(2)
  f.control(a, 'suspend')
  const suspended = f.read(page)
  assert.deepEqual([suspended.status, suspended.lastReportAt, suspended.lastSequence], ['suspended', iso(1), 4])
  f.time(0)
  const future = f.read(page)
  assert.deepEqual([future.status, future.lastReportAt, future.lastSequence], ['suspended', iso(1), 4])
})

test('detail hides unknown operations, foreign actors, non-targets, and damaged unselected targets', t => {
  const f = fixture(t)
  const page = f.start()
  f.time(900_000)
  const before = f.snapshot()
  assert.throws(() => f.read(page, a, other), missing)
  assert.throws(() => f.read({ operationId: randomUUID() }), missing)
  assert.throws(() => f.read(page, c), missing)
  assert.deepEqual(f.snapshot(), before)
  f.inspect.prepare('UPDATE assignment SET binding = ? WHERE id = ?').run(randomUUID(), b.id)
  assert.throws(() => f.read(page), missing)
  assert.deepEqual(f.snapshot(), before)
})

for (const [label, changed] of [
  ['site movement', { ...b, site: 's2' }],
  ['replacement', { ...b, generation: 2, fingerprint: 'd'.repeat(64) }],
  ['retirement', null],
]) {
  test(`detail hides the entire batch after unselected target ${label}`, t => {
    const f = fixture(t)
    const page = f.start()
    f.open({ devices: [a, c, ...(changed ? [changed] : [])] })
    const before = f.snapshot()
    assert.throws(() => f.read(page), missing)
    assert.deepEqual(f.snapshot(), before)
  })
}

const internal = error => error instanceof Error && error.status === undefined

for (const [label, trigger, expected = internal] of [
  ['ignored audit', 'BEFORE INSERT ON report_watch_device_audit BEGIN SELECT RAISE(IGNORE); END'],
  ['deleted audit', `AFTER INSERT ON report_watch_device_audit BEGIN
    DELETE FROM report_watch_device_audit WHERE rowid = NEW.rowid; END`],
  ['rewritten audit', `AFTER INSERT ON report_watch_device_audit BEGIN
    UPDATE report_watch_device_audit SET generation = 2 WHERE rowid = NEW.rowid; END`],
  ['unexpected trigger write', 'AFTER UPDATE ON report_watch BEGIN INSERT INTO deferred_child VALUES (1); END',
    { status: 503, code: 'unavailable' }],
]) {
  test(`detail rolls back expiry on ${label} and can retry`, t => {
    const f = fixture(t)
    const page = f.start()
    f.time(900_000)
    f.inspect.exec(`
      CREATE TABLE deferred_parent (id INTEGER PRIMARY KEY);
      CREATE TABLE deferred_child (id INTEGER REFERENCES deferred_parent(id) DEFERRABLE INITIALLY DEFERRED);
      CREATE TRIGGER reject_read ${trigger};
    `)
    const before = f.snapshot()
    assert.throws(() => f.read(page), expected)
    assert.deepEqual(f.snapshot(), before)
    assert.deepEqual(f.rows('deferred_child'), [])
    f.inspect.exec('DROP TRIGGER reject_read')
    assert.equal(f.read(page).item.state, 'expired')
    assert.deepEqual(f.audit(), [{
      operation_id: page.operationId, actor_hash: actorHash(admin), id: a.id,
      generation: 1n, recorded_at: iso(900_000),
    }])
    assert.deepEqual(f.rows('report_watch_batch_audit'), before[2])
  })
}

test('detail rolls back expiry on failed commit and can retry', t => {
  const f = fixture(t)
  const page = f.start()
  const watchId = page.items[0].watchId
  f.time(900_000)
  f.inspect.exec(`
    CREATE UNIQUE INDEX watch_operation_state ON report_watch(operation_id, state);
    CREATE TABLE deferred_child (
      operation_id TEXT NOT NULL, state TEXT NOT NULL,
      FOREIGN KEY (operation_id, state) REFERENCES report_watch(operation_id, state)
        DEFERRABLE INITIALLY DEFERRED
    );
  `)
  f.inspect.prepare("INSERT INTO deferred_child VALUES (?, 'waiting')").run(watchId)
  const before = f.snapshot()
  assert.throws(() => f.read(page), { code: 'ERR_SQLITE_ERROR', errcode: 787 })
  assert.deepEqual(f.snapshot(), before)
  assert.deepEqual(f.rows('deferred_child'), [{ operation_id: watchId, state: 'waiting' }])
  f.inspect.exec('DROP TABLE deferred_child')
  assert.equal(f.read(page).item.state, 'expired')
  assert.deepEqual(f.audit(), [{
    operation_id: page.operationId, actor_hash: actorHash(admin), id: a.id,
    generation: 1n, recorded_at: iso(900_000),
  }])
  assert.deepEqual(f.rows('report_watch_batch_audit'), before[2])
})

for (const [label, fields] of [
  ['wrong expiry', "expires_at = '2026-05-01T12:15:00.001Z'"],
  ['waiting with a finish time', `finished_at = '${iso(1)}'`],
  ['waiting with a sequence', 'sequence = 1'],
  ['wrong expired finish', `state = 'expired', finished_at = '${iso(899_999)}'`],
  ['cancelled at expiry', `state = 'cancelled', finished_at = '${iso(900_000)}'`],
  ['interrupted before start', `state = 'interrupted', finished_at = '${iso(-1)}'`],
  ['received without a sequence', `state = 'received', finished_at = '${iso(1)}'`],
  ['received with zero sequence', `state = 'received', finished_at = '${iso(1)}', sequence = 0`],
  ['received with unsafe sequence', `state = 'received', finished_at = '${iso(1)}', sequence = 9223372036854775807`],
  ['unsafe baseline sequence', 'baseline_sequence = 9223372036854775807'],
  ['received without a latest report', `state = 'received', finished_at = '${iso(1)}', sequence = 2`],
]) {
  test(`detail hides selected watch with ${label} before applying expiry`, t => {
    const f = fixture(t)
    const page = f.start()
    f.inspect.prepare(`UPDATE report_watch SET ${fields} WHERE operation_id = ?`).run(page.items[0].watchId)
    f.time(900_000)
    const before = f.snapshot()
    assert.throws(() => f.read(page), missing)
    assert.deepEqual(f.snapshot(), before)
  })
}

for (const [label, fields] of [
  ['sequence higher than the latest report', 'sequence = 3'],
  ['equal sequence with a different finish time', `finished_at = '${iso(2)}'`],
]) {
  test(`detail hides received watch with ${label}`, t => {
    const f = fixture(t)
    const page = f.start()
    f.time(1)
    f.report(a, 2)
    f.inspect.prepare(`UPDATE report_watch SET ${fields} WHERE operation_id = ?`).run(page.items[0].watchId)
    const before = f.snapshot()
    assert.throws(() => f.read(page), missing)
    assert.deepEqual(f.snapshot(), before)
  })
}

test('detail leaves a newer watch for the same binding untouched', t => {
  const f = fixture(t)
  const page = f.start([a])
  f.time(1)
  f.report(a, 2)
  const newer = f.start([a], other)
  f.time(900_001)
  const before = f.rows('report_watch')
  assert.equal(f.read(page).item.watchId, page.items[0].watchId)
  assert.deepEqual(f.rows('report_watch'), before)
  assert.equal(before.find(row => row.operation_id === newer.items[0].watchId).state, 'waiting')
})

for (const [label, statement] of [
  ['missing start audit', "DELETE FROM report_watch_batch_audit WHERE operation_id = ? AND action = 'start'"],
  ['missing unselected target', 'DELETE FROM report_watch_batch_target WHERE operation_id = ? AND ordinal = 1'],
  ['unsafe unselected generation', `UPDATE report_watch_batch_target SET generation = 9223372036854775807
    WHERE operation_id = ? AND ordinal = 1`],
]) {
  test(`detail quarantines a batch with ${label}`, t => {
    const f = fixture(t)
    const page = f.start()
    f.inspect.prepare(statement).run(page.operationId)
    f.time(900_000)
    const before = f.snapshot()
    assert.throws(() => f.read(page), missing)
    assert.deepEqual(f.snapshot(), before)
  })
}

test('detail quarantines an unsafe latest report sequence before settling a waiting watch', t => {
  const f = fixture(t)
  const page = f.start()
  f.inspect.prepare('UPDATE installation SET sequence = 9223372036854775807, received_at = ? WHERE id = ?')
    .run(iso(1), a.id)
  f.time(900_000)
  const before = f.snapshot()
  assert.throws(() => f.read(page), missing)
  assert.deepEqual(f.snapshot(), before)
})
