import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { createRegistry } from './registry.mjs'

const epoch = Date.parse('2026-12-27T00:00:00Z')
const iso = offset => new Date(epoch + offset).toISOString()
const admin = { id: 'admin', issuer: 'issuer', subject: 'a', label: 'Admin', role: 'admin', sites: [] }
const other = { ...admin, id: 'other', subject: 'b' }
const viewer = { ...admin, id: 'viewer', subject: 'v', role: 'viewer', sites: ['north'] }
const devices = Array.from({ length: 5 }, (_, index) => ({
  id: `pc-${index}`, name: `PC ${index}`, site: 'north', generation: 1,
  fingerprint: (index + 1).toString(16).padStart(64, '0'),
}))
const [first, second, third, fourth, fifth] = devices
const unavailable = { status: 503, code: 'unavailable' }
const missing = { status: 404, code: 'not-found' }
const auditTables = ['report_watch_audit', 'report_watch_device_audit', 'report_watch_batch_audit']
const evidence = (sequence, offset, version = '1.0.0', os = 'linux') =>
  ({ sequence, receivedAt: iso(offset), os, version })
const versionRow = ({ id }, baselineSequence, baseline = null, latest = null) =>
  ({ id, baselineSequence, baseline, latest })

function fixture(t) {
  t.mock.timers.enable({ apis: ['Date'], now: epoch })
  const directory = mkdtempSync(join(tmpdir(), 'rete-batch-versions-'))
  const db = join(directory, 'registry.sqlite')
  let registry
  let sql
  t.after(() => {
    registry?.close()
    sql?.close()
    rmSync(directory, { recursive: true, force: true })
  })
  function reopen(selected = devices) {
    registry?.close()
    registry = createRegistry({
      db, devices: selected, members: [admin, other, viewer],
      organization: { id: 'org', label: 'Fleet' },
      sites: [{ id: 'north', label: 'North' }, { id: 'south', label: 'South' }],
    })
  }
  reopen()
  sql = new DatabaseSync(db)
  const rows = table => sql.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all()
  return {
    reopen, sql, rows,
    time: offset => t.mock.timers.setTime(epoch + offset),
    start(selected = [first, second], member = admin) {
      return registry.startWatchBatch(member, {
        operationId: randomUUID(), targets: selected.map(({ id }) => ({
          id, editVersion: registry.detail(member, id).device.editVersion,
        })),
      })
    },
    read: (page, member = admin) => registry.watchBatch(member, page.operationId, false, false, false, false, true),
    followUp: page => registry.watchBatch(admin, page.operationId, false, true),
    report({ id, fingerprint, generation }, { sequence, os, version }) {
      assert.deepEqual(registry.report(fingerprint, { id, generation, sequence, os, version }), { accepted: true })
    },
    control({ id }, action) {
      const { revision } = registry.detail(admin, id).device.reportControl
      registry.controlReport(admin, id, { action, revision })
    },
    snapshot: () => ['report_watch', ...auditTables].map(rows),
  }
}

test('versions preserve target order, exclusions, and original acceptance after a newer follow-up report', t => {
  const f = fixture(t)
  const baseline = evidence(2, 0)
  f.report(first, baseline)
  f.report(fifth, baseline)
  f.start([third], other)
  f.control(second, 'suspend')
  const page = f.start([fourth, fifth, third, second, first])
  f.time(1)
  assert.deepEqual(f.read(page).versions, [
    versionRow(fourth, 0), versionRow(fifth, 2, baseline, baseline),
    versionRow(third, null), versionRow(second, null), versionRow(first, 2, baseline, baseline),
  ])

  const accepted = evidence(5, 2, '2.0.0')
  const latest = evidence(8, 2, '3.0.0', 'windows')
  const resumed = evidence(1, 2)
  f.time(2)
  f.report(first, accepted)
  f.report(first, latest)
  f.control(second, 'resume')
  f.report(second, resumed)

  f.time(3)
  const expected = f.followUp(page)
  const before = auditTables.map(table => f.rows(table).length)
  const view = f.read(page)
  assert.deepEqual(view, {
    ...expected,
    versions: [
      versionRow(fourth, 0), versionRow(fifth, 2, baseline, baseline),
      versionRow(third, null), versionRow(second, null, null, resumed),
      versionRow(first, 2, baseline, latest),
    ],
  })
  assert.deepEqual(view.items.map(({ state }) => state), ['waiting', 'waiting', 'busy', 'suspended', 'received'])
  assert.deepEqual(view.items[4], { ...page.items[4], state: 'received', finishedAt: accepted.receivedAt, sequence: 5 })
  const [watches, deviceReads, batchReads] = auditTables.map((table, index) => f.rows(table).slice(before[index]))
  assert.deepEqual(watches, [])
  assert.deepEqual(deviceReads.map(({ id, operation_id, recorded_at }) => [id, operation_id, recorded_at]),
    view.items.map(({ id }) => [id, page.operationId, iso(3)]))
  assert.deepEqual(batchReads.map(({ operation_id, action, target_count, recorded_at }) =>
    [operation_id, action, target_count, recorded_at]), [[page.operationId, 'read', 5, iso(3)]])
})

test('versions omit baseline and original acceptance only as they leave retained history', t => {
  const f = fixture(t)
  f.report(first, evidence(1, 0))
  const page = f.start([first])
  for (let sequence = 2; sequence <= 22; sequence++) {
    f.time(sequence)
    const latest = evidence(sequence, sequence, '2.0.0')
    f.report(first, latest)
    if (sequence >= 20) {
      const view = f.read(page)
      assert.deepEqual(view.versions, [versionRow(first, 1, sequence === 20 ? evidence(1, 0) : null, latest)])
      assert.deepEqual(view.items[0], { ...page.items[0], state: 'received', finishedAt: iso(2), sequence: 2 })
    }
  }
})

test('versions require batch ownership and every original binding, including excluded targets', t => {
  const f = fixture(t)
  f.control(second, 'suspend')
  const page = f.start()
  const before = f.snapshot()
  assert.throws(() => f.read(page, null), { status: 401, code: 'unauthenticated' })
  assert.throws(() => f.read(page, viewer), { status: 403, code: 'forbidden' })
  assert.throws(() => f.read(page, other), missing)
  assert.deepEqual(f.snapshot(), before)

  f.reopen([first, { ...second, generation: 2, fingerprint: 'f'.repeat(64) }, third, fourth, fifth])
  const rebound = f.snapshot()
  assert.throws(() => f.read(page), missing)
  assert.deepEqual(f.snapshot(), rebound)
})

test('versions preserve a moved device replay floor without inventing a baseline report', t => {
  const f = fixture(t)
  f.report(first, evidence(5, 0))
  const previous = f.start([first])
  f.reopen([{ ...first, site: 'south' }, second, third, fourth, fifth])
  const page = f.start([first])
  assert.throws(() => f.read(previous), missing)
  assert.deepEqual(f.read(page).versions, [versionRow(first, 5)])
  f.time(1)
  const latest = evidence(7, 1, '2.0.0')
  f.report(first, latest)
  assert.deepEqual(f.read(page).versions, [versionRow(first, 5, null, latest)])
})

for (const [label, mutation] of [
  ['negative baseline', "UPDATE report_watch SET baseline_sequence = -1 WHERE id = 'pc-1'"],
  ['baseline beyond installation sequence', "UPDATE report_watch SET baseline_sequence = 9 WHERE id = 'pc-1'"],
  ['missing baseline inside retained range', 'DELETE FROM report_history WHERE sequence = 2'],
  ['expanded-year baseline timestamp', "UPDATE report_history SET received_at = '+010000-01-01T00:00:00.000Z' WHERE sequence = 2"],
  ['missing acceptance inside retained range', 'DELETE FROM report_history WHERE sequence = 5'],
  ['missing acceptance with fewer than 20 newer reports', 'DELETE FROM report_history WHERE sequence <= 5'],
  ['acceptance timestamp differs from completion', `UPDATE report_history SET received_at = '${iso(3)}' WHERE sequence = 5`],
  ['another acceptance lies between baseline and completion', `INSERT INTO report_history
    (binding, sequence, received_at, os, version)
    SELECT binding, 3, received_at, os, version FROM report_history WHERE sequence = 5`],
  ['missing latest report', 'DELETE FROM report_history WHERE sequence = 8'],
  ['latest timestamp disagrees with installation', `UPDATE report_history SET received_at = '${iso(3)}' WHERE sequence = 8`],
  ['latest OS disagrees with installation', "UPDATE report_history SET os = 'windows' WHERE sequence = 8"],
  ['latest version disagrees with installation', "UPDATE report_history SET version = '9.0.0' WHERE sequence = 8"],
]) {
  test(`versions reject ${label} and roll back expiry and audits`, t => {
    const f = fixture(t)
    f.report(second, evidence(1, 0))
    f.report(second, evidence(2, 0))
    const page = f.start()
    f.time(1)
    f.report(second, evidence(5, 1))
    f.time(2)
    f.report(second, evidence(8, 2))
    f.sql.exec(mutation)
    f.time(900_001)
    const before = f.snapshot()
    assert.equal(before[0][0].state, 'waiting')
    assert.throws(() => f.read(page), unavailable)
    assert.deepEqual(f.snapshot(), before)
  })
}

for (const [label, mutation] of [
  ['waiting baseline below installation sequence', 'UPDATE report_watch SET baseline_sequence = 1'],
  ['missing same-sequence baseline and latest report', 'DELETE FROM report_history WHERE sequence = 2'],
]) {
  test(`versions reject ${label} without adding audits`, t => {
    const f = fixture(t)
    f.report(first, evidence(1, 0))
    f.report(first, evidence(2, 0))
    const page = f.start([first])
    f.sql.exec(mutation)
    const before = f.snapshot()
    assert.throws(() => f.read(page), unavailable)
    assert.deepEqual(f.snapshot(), before)
  })
}

test('versions roll back expiry and device audits when the batch read audit fails', t => {
  const f = fixture(t)
  const page = f.start()
  f.time(900_001)
  f.sql.exec(`CREATE TRIGGER reject_version_read BEFORE INSERT ON report_watch_batch_audit
    WHEN NEW.action = 'read' BEGIN SELECT RAISE(IGNORE); END`)
  const before = f.snapshot()
  assert.throws(() => f.read(page))
  assert.deepEqual(f.snapshot(), before)
  f.sql.exec('DROP TRIGGER reject_version_read')
  const view = f.read(page)
  assert.deepEqual(view.items.map(({ state }) => state), ['expired', 'expired'])
  assert.deepEqual(view.versions, [versionRow(first, 0), versionRow(second, 0)])
  assert.equal(f.rows('report_watch_device_audit').length, 2)
  assert.deepEqual(f.rows('report_watch_batch_audit').map(({ action }) => action), ['start', 'read'])
})
