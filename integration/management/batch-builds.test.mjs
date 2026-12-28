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
const devices = Array.from({ length: 4 }, (_, index) => ({
  id: `pc-${index}`, name: `PC ${index}`, site: 'north', generation: 1,
  fingerprint: (index + 1).toString(16).padStart(64, '0'),
}))
const [first, second, third, fourth] = devices
const build = {
  schemaVersion: 1, os: 'linux', version: '1.2.3', profile: 'agent',
  terminalExcluded: false, microphoneExcluded: true,
}
const unavailable = { status: 503, code: 'unavailable' }
const missing = { status: 404, code: 'not-found' }
const auditTables = ['report_watch_audit', 'report_watch_device_audit', 'report_watch_batch_audit']

function fixture(t) {
  t.mock.timers.enable({ apis: ['Date'], now: epoch })
  const directory = mkdtempSync(join(tmpdir(), 'rete-batch-builds-'))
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
    registry = undefined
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
    start(selected = [first, second]) {
      return registry.startWatchBatch(admin, {
        operationId: randomUUID(), targets: selected.map(({ id }) => ({
          id, editVersion: registry.detail(admin, id).device.editVersion,
        })),
      })
    },
    read: (page, member = admin) => registry.watchBatch(member, page.operationId, false, false, true),
    modes: (page, ...modes) => registry.watchBatch(admin, page.operationId, ...modes),
    report({ id, fingerprint, generation }, sequence, evidence) {
      assert.deepEqual(registry.report(fingerprint, {
        id, generation, sequence, os: 'linux', version: evidence?.version ?? build.version,
        ...(evidence !== undefined && { desktopBuild: evidence }),
      }), { accepted: true })
    },
    suspend({ id }) {
      const { revision } = registry.detail(admin, id).device.reportControl
      registry.controlReport(admin, id, { action: 'suspend', revision })
    },
    snapshot: () => ['report_watch', ...auditTables].map(rows),
  }
}

test('builds follow target order and expose only current evidence, including during suspension or outage', t => {
  const f = fixture(t)
  const page = f.start([fourth, third, second, first])
  f.time(1)
  for (const device of [first, second, third]) f.report(device, 1, build)
  f.time(2)
  const latest = { ...build, version: '2.0.0', terminalExcluded: true }
  f.report(second, 2, latest)
  f.report(third, 2)
  f.suspend(second)
  f.sql.exec("UPDATE site_review_outage SET active = 1 WHERE site = 'north'")
  const before = auditTables.map(table => f.rows(table).length)

  f.time(3)
  const view = f.read(page)
  assert.equal(view.asOf, iso(3))
  assert.deepEqual(view.items.map(({ id, state, sequence }) => [id, state, sequence]), [
    [fourth.id, 'waiting', null], [third.id, 'received', 1],
    [second.id, 'received', 1], [first.id, 'received', 1],
  ])
  assert.deepEqual(view.followUp, [
    { id: fourth.id, status: 'outage', lastReportAt: null, lastSequence: null },
    { id: third.id, status: 'outage', lastReportAt: iso(2), lastSequence: 2 },
    { id: second.id, status: 'suspended', lastReportAt: iso(2), lastSequence: 2 },
    { id: first.id, status: 'outage', lastReportAt: iso(1), lastSequence: 1 },
  ])
  assert.deepEqual(view.builds, [
    { id: fourth.id, build: null }, { id: third.id, build: null },
    { id: second.id, build: { ...latest, receivedAt: iso(2) } },
    { id: first.id, build: { ...build, receivedAt: iso(1) } },
  ])
  const [watchAudits, deviceAudits, batchAudits] = auditTables.map(
    (table, index) => f.rows(table).slice(before[index]),
  )
  assert.deepEqual(watchAudits, [])
  assert.deepEqual(deviceAudits.map(({ id, operation_id, recorded_at }) => [id, operation_id, recorded_at]),
    view.items.map(({ id }) => [id, page.operationId, view.asOf]))
  assert.deepEqual(batchAudits.map(({ operation_id, action, target_count, recorded_at }) =>
    [operation_id, action, target_count, recorded_at]), [[page.operationId, 'read', 4, view.asOf]])

  const { builds, followUp, asOf, ...plain } = view
  assert.equal(builds.length, plain.items.length)
  assert.deepEqual(f.modes(page), plain)
  assert.deepEqual(f.modes(page, false, true), { ...plain, asOf, followUp })
  const attempts = f.modes(page, true)
  assert.ok(Array.isArray(attempts.attempts))
  assert.equal(Object.hasOwn(attempts, 'builds'), false)
  assert.equal(Object.hasOwn(attempts, 'followUp'), false)
  const after = f.snapshot()
  for (const modes of [[true, false, true], [false, true, true], [true, true, true]]) {
    assert.throws(() => f.modes(page, ...modes), { status: 400, code: 'invalid-watch-batch' })
  }
  assert.deepEqual(f.snapshot(), after)
})

test('builds require the batch author and every original binding, including excluded targets', t => {
  const f = fixture(t)
  f.suspend(second)
  const page = f.start()
  assert.equal(page.items[1].state, 'suspended')
  const before = f.snapshot()
  assert.throws(() => f.read(page, null), { status: 401, code: 'unauthenticated' })
  assert.throws(() => f.read(page, viewer), { status: 403, code: 'forbidden' })
  assert.throws(() => f.read(page, other), missing)
  assert.deepEqual(f.snapshot(), before)

  f.reopen([first, { ...second, generation: 2, fingerprint: 'f'.repeat(64) }, third, fourth])
  const replaced = f.snapshot()
  assert.throws(() => f.read(page), missing)
  assert.deepEqual(f.snapshot(), replaced)
})

test('builds omit pre-move evidence when a device retains its replay floor', t => {
  const f = fixture(t)
  f.report(first, 5, build)
  f.reopen([{ ...first, site: 'south' }, second, third, fourth])
  const page = f.start([first])
  assert.deepEqual(f.read(page).followUp, [
    { id: first.id, status: 'never-reported', lastReportAt: null, lastSequence: null },
  ])
  assert.deepEqual(f.read(page).builds, [{ id: first.id, build: null }])
  f.time(1)
  f.report(first, 6, build)
  assert.deepEqual(f.read(page).builds, [{ id: first.id, build: { ...build, receivedAt: iso(1) } }])
})

test('builds accept migrated SQL NULL history alongside current evidence', t => {
  const f = fixture(t)
  const page = f.start([first])
  f.time(1)
  f.report(first, 1, build)
  f.sql.exec('ALTER TABLE report_history DROP COLUMN desktop_build')
  f.reopen()
  const history = f.sql.prepare('SELECT desktop_build FROM report_history').all()
  assert.deepEqual(history.map(row => row.desktop_build), [null])
  assert.deepEqual(f.read(page).builds, [{ id: first.id, build: { ...build, receivedAt: iso(1) } }])
  f.time(2)
  f.report(first, 2)
  assert.deepEqual(f.read(page).builds, [{ id: first.id, build: null }])
})

for (const [label, mutation] of [
  ['malformed history', "UPDATE report_history SET desktop_build = '{' WHERE sequence = 2"],
  ['malformed current build', "UPDATE report_desktop_build SET desktop_build = '{'"],
  ['missing current build', 'DELETE FROM report_desktop_build'],
  ['mismatched fields', 'UPDATE report_history SET desktop_build = ? WHERE sequence = 2'],
  ['stale sequence', 'DELETE FROM report_history WHERE sequence = 2'],
  ['mismatched timestamp', `UPDATE report_history SET received_at = '${iso(1)}' WHERE sequence = 2`],
]) {
  test(`builds reject ${label} and roll back watch expiry and read audits`, t => {
    const f = fixture(t)
    const page = f.start()
    f.time(1)
    f.report(second, 1, build)
    f.time(2)
    f.report(second, 2, build)
    const bindings = mutation.includes('?') ? [JSON.stringify({ ...build, microphoneExcluded: false })] : []
    f.sql.prepare(mutation).run(...bindings)
    f.time(900_001)
    const before = f.snapshot()
    assert.throws(() => f.read(page), unavailable)
    assert.deepEqual(f.snapshot(), before)
  })
}

test('builds roll back device audits and expiry when the batch read audit fails', t => {
  const f = fixture(t)
  const page = f.start()
  f.time(900_001)
  f.sql.exec(`CREATE TRIGGER reject_read BEFORE INSERT ON report_watch_batch_audit
    WHEN NEW.action = 'read' BEGIN SELECT RAISE(IGNORE); END`)
  const before = f.snapshot()
  assert.throws(() => f.read(page))
  assert.deepEqual(f.snapshot(), before)
  f.sql.exec('DROP TRIGGER reject_read')
  const view = f.read(page)
  assert.deepEqual(view.items.map(({ state }) => state), ['expired', 'expired'])
  assert.equal(f.rows('report_watch_device_audit').length, 2)
  assert.deepEqual(f.rows('report_watch_batch_audit').map(({ action }) => action), ['start', 'read'])
})
