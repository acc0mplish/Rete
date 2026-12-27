import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { createRegistry } from './registry.mjs'

const admin = { id: 'admin', label: 'Admin', role: 'admin', issuer: 'issuer', subject: 'a', sites: [] }
const other = { ...admin, id: 'other', subject: 'b' }
const viewer = { ...admin, id: 'viewer', subject: 'v', role: 'viewer', sites: ['s1'] }
const fleet = Array.from({ length: 100 }, (_, index) => ({
  id: `pc-${index}`, name: `PC ${index}`, site: 's1', generation: 1,
  fingerprint: (index + 1).toString(16).padStart(64, '0'),
}))
const [first, second, third, fourth] = fleet
const epoch = Date.parse('2026-05-01T12:00:00.000Z')
const iso = offset => new Date(epoch + offset).toISOString()
const missing = { status: 404, code: 'not-found' }

function fixture(t, devices = fleet.slice(0, 4)) {
  t.mock.timers.enable({ apis: ['Date'], now: epoch })
  const directory = mkdtempSync(join(tmpdir(), 'rete-batch-follow-up-'))
  const db = join(directory, 'registry.sqlite')
  const inspect = new DatabaseSync(db)
  let registry
  t.after(() => {
    registry?.close()
    inspect.close()
    rmSync(directory, { recursive: true, force: true })
  })
  function open(selected = devices) {
    registry?.close()
    registry = undefined
    registry = createRegistry({
      db, devices: selected, members: [admin, other, viewer],
      organization: { id: 'org', label: 'Fleet' }, sites: [{ id: 's1', label: 'Seoul' }],
    })
    return registry
  }
  const rows = table => inspect.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all()
  open()
  return {
    open, inspect, rows,
    time: offset => t.mock.timers.setTime(epoch + offset),
    start(selected = [first, second], member = admin) {
      return registry.startWatchBatch(member, {
        operationId: randomUUID(), targets: selected.map(({ id }) => ({
          id, editVersion: registry.detail(member, id).device.editVersion,
        })),
      })
    },
    read: (page, member = admin) => registry.watchBatch(member, page.operationId, false, true),
    plain: page => registry.watchBatch(admin, page.operationId),
    attempts: page => registry.watchBatch(admin, page.operationId, true),
    detail: (page, { id }) => registry.batchDevice(admin,
      new URLSearchParams({ operation: page.operationId, device: id })),
    control({ id }, action) {
      const { revision } = registry.detail(admin, id).device.reportControl
      registry.controlReport(admin, id, { action, revision })
    },
    report({ id, fingerprint, generation }, sequence) {
      assert.deepEqual(registry.report(fingerprint, { id, generation, sequence, os: 'linux', version: '1.0.0' }),
        { accepted: true })
    },
    snapshot: () => ['report_watch', 'report_watch_audit', 'report_lease', 'report_lease_audit',
      'report_watch_batch', 'report_watch_batch_target', 'report_watch_batch_audit',
      'report_watch_device_audit'].map(rows),
  }
}

test('follow-up keeps mixed original outcomes in order and projects current report status', t => {
  const f = fixture(t)
  f.start([third], other)
  f.control(second, 'suspend')
  const page = f.start([fourth, third, second, first])
  assert.deepEqual(page.items.map(({ state }) => state), ['waiting', 'busy', 'suspended', 'waiting'])
  assert.deepEqual(f.plain(page), page)
  assert.equal(Object.hasOwn(f.attempts(page), 'followUp'), false)

  f.time(5)
  f.report(first, 2)
  f.time(10)
  f.report(first, 3)
  f.control(second, 'resume')
  f.report(second, 1)
  f.control(first, 'suspend')
  f.inspect.exec("UPDATE site_review_outage SET active = 1 WHERE site = 's1'")
  const view = f.read(page)
  assert.deepEqual(view, {
    ...f.plain(page), asOf: iso(10),
    followUp: [
      { id: fourth.id, status: 'outage', lastReportAt: null, lastSequence: null },
      { id: third.id, status: 'outage', lastReportAt: null, lastSequence: null },
      { id: second.id, status: 'outage', lastReportAt: iso(10), lastSequence: 1 },
      { id: first.id, status: 'suspended', lastReportAt: iso(10), lastSequence: 3 },
    ],
  })
  assert.deepEqual(view.items.slice(0, 3), page.items.slice(0, 3))
  assert.deepEqual(view.items[3], { ...page.items[3], state: 'received', finishedAt: iso(5), sequence: 2 })

  f.control(first, 'resume')
  f.inspect.exec("UPDATE site_review_outage SET active = 0 WHERE site = 's1'")
  const resumed = f.read(page)
  assert.deepEqual(resumed.items, view.items)
  assert.deepEqual(resumed.followUp.map(({ status }) => status), ['never-reported', 'never-reported', 'normal', 'normal'])
  for (const [index, device] of [fourth, third, second, first].entries()) {
    const { item, status, lastReportAt, lastSequence, asOf } = f.detail(page, device)
    assert.equal(asOf, resumed.asOf)
    assert.deepEqual(item, resumed.items[index])
    assert.deepEqual({ id: device.id, status, lastReportAt, lastSequence }, resumed.followUp[index])
  }
})

test('follow-up uses one millisecond timestamp and applies the report-age boundaries', t => {
  const f = fixture(t)
  const page = f.start()
  f.time(1)
  f.report(first, 2)
  f.time(10)
  f.report(second, 3)
  for (const [offset, statuses] of [
    [9, ['normal', 'pending']],
    [180_001, ['normal', 'normal']],
    [180_002, ['delayed', 'normal']],
    [900_001, ['delayed', 'delayed']],
    [900_002, ['long-unreported', 'delayed']],
    [900_011, ['long-unreported', 'long-unreported']],
  ]) {
    f.time(offset)
    const view = f.read(page)
    assert.equal(view.asOf, iso(offset))
    assert.deepEqual(view.followUp, [
      { id: first.id, status: statuses[0], lastReportAt: iso(1), lastSequence: 2 },
      { id: second.id, status: statuses[1], lastReportAt: iso(10), lastSequence: 3 },
    ])
    assert.deepEqual(f.rows('report_watch_device_audit').slice(-2).map(row => row.recorded_at),
      [view.asOf, view.asOf])
    assert.equal(f.rows('report_watch_batch_audit').at(-1).recorded_at, view.asOf)
  }
})

test('follow-up rejects unauthorized readers and a replacement of an excluded target', t => {
  const f = fixture(t)
  f.control(second, 'suspend')
  const page = f.start()
  assert.equal(page.items[1].state, 'suspended')
  f.time(900_000)
  const before = f.snapshot()
  assert.throws(() => f.read(page, null), { status: 401, code: 'unauthenticated' })
  assert.throws(() => f.read(page, viewer), { status: 403, code: 'forbidden' })
  assert.throws(() => f.read(page, other), missing)
  assert.deepEqual(f.snapshot(), before)

  f.open([first, { ...second, generation: 2, fingerprint: 'f'.repeat(64) }, third, fourth])
  const replaced = f.snapshot()
  assert.throws(() => f.read(page), missing)
  assert.deepEqual(f.snapshot(), replaced)
})

for (const [label, condition] of [
  ['second device audit', `report_watch_device_audit WHEN NEW.id = '${second.id}'`],
  ['batch read audit', "report_watch_batch_audit WHEN NEW.action = 'read'"],
]) {
  test(`follow-up rolls back all expiry and audit writes when the ${label} fails`, t => {
    const f = fixture(t)
    const page = f.start()
    f.time(900_000)
    f.inspect.exec(`CREATE TRIGGER reject_follow_up BEFORE INSERT ON ${condition}
      BEGIN SELECT RAISE(IGNORE); END`)
    const before = f.snapshot()
    assert.throws(() => f.read(page))
    assert.deepEqual(f.snapshot(), before)
    f.inspect.exec('DROP TRIGGER reject_follow_up')
    const retried = f.read(page)
    assert.deepEqual(retried.items.map(({ state, finishedAt }) => [state, finishedAt]),
      [['expired', retried.asOf], ['expired', retried.asOf]])
    assert.equal(f.rows('report_watch_device_audit').length, 2)
    assert.deepEqual(f.rows('report_watch_batch_audit').map(({ action }) => action), ['start', 'read'])
  })
}

test('follow-up at the 100-target limit settles and audits every target once', t => {
  const f = fixture(t, fleet)
  const selected = [...fleet].reverse()
  const page = f.start(selected)
  f.time(900_001)
  const view = f.read(page)
  assert.equal(view.asOf, iso(900_001))
  assert.deepEqual(view.items, page.items.map(item => ({
    ...item, state: 'expired', finishedAt: iso(900_000),
  })))
  assert.deepEqual(view.followUp, selected.map(({ id }) => ({
    id, status: 'never-reported', lastReportAt: null, lastSequence: null,
  })))
  assert.deepEqual(f.rows('report_watch_device_audit').map(({ id, generation, operation_id, recorded_at }) =>
    [id, generation, operation_id, recorded_at]),
  selected.map(({ id, generation }) => [id, generation, page.operationId, view.asOf]))
  assert.deepEqual(f.rows('report_watch_batch_audit').slice(1).map(
    ({ operation_id, action, target_count, recorded_at }) => [operation_id, action, target_count, recorded_at]),
  [[page.operationId, 'read', 100, view.asOf]])
  assert.deepEqual(f.rows('report_watch_audit').filter(({ state }) => state === 'expired')
    .map(({ operation_id, recorded_at }) => [operation_id, recorded_at]),
  page.items.map(({ watchId }) => [watchId, view.asOf]))
  const { asOf, followUp, ...plain } = view
  assert.deepEqual(f.plain(page), plain)
})
