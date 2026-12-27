import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { createRegistry } from './registry.mjs'

const admin = { id: 'admin', label: 'Admin', role: 'admin', issuer: 'issuer', subject: 'admin', sites: [] }
const pc = { id: 'pc1', name: 'Office PC', site: 's1', generation: 1, fingerprint: 'a'.repeat(64) }
const operationId = '12345678-abcd-4abc-8abc-123456789001'
const now = Date.parse('2026-05-01T12:00:00.000Z')
const deadline = new Date(now + 900_000).toISOString()
const stale = { status: 409, code: 'stale-watch' }
const tables = [
  'report_watch', 'report_watch_scope', 'report_watch_audit',
  'report_control', 'report_control_event', 'report_recovery',
]

function fixture(t) {
  t.mock.timers.enable({ apis: ['Date'], now })
  const directory = mkdtempSync(join(tmpdir(), 'rete-report-watch-atomicity-'))
  const db = join(directory, 'registry.sqlite')
  let registry
  let inspect
  t.after(() => {
    inspect?.close()
    registry?.close()
    rmSync(directory, { recursive: true, force: true })
  })
  function reopen() {
    registry?.close()
    registry = null
    registry = createRegistry({
      db, devices: [pc], members: [admin], organization: { id: 'org', label: 'Organization' },
      sites: [{ id: pc.site, label: 'Seoul' }],
    })
  }
  reopen()
  inspect = new DatabaseSync(db)
  const detail = () => registry.detail(admin, pc.id).device
  return {
    inspect, reopen,
    group() {
      const { editVersion } = detail()
      registry.assign(admin, { targets: [{ id: pc.id, editVersion }], changes: { group: 'Lab' } })
    },
    report(sequence) {
      assert.deepEqual(registry.report(pc.fingerprint, {
        id: pc.id, generation: pc.generation, sequence, os: 'linux', version: '1.0.0',
      }), { accepted: true })
    },
    control: () => detail().reportControl,
    change: (action, revision) => registry.controlReport(admin, pc.id, { action, revision }),
    watch: () => registry.reportWatch(admin, pc.id).watch,
    write: (action, revision = detail().reportControl.revision) =>
      registry.reportWatch(admin, pc.id, { action, revision, operationId }).watch,
    snapshot: () => Object.fromEntries(tables.map(table =>
      [table, inspect.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all()])),
  }
}

function assertRollback(f, operation, table, run) {
  const before = f.snapshot()
  f.inspect.exec(`
    CREATE TRIGGER ignore_write BEFORE ${operation} ON ${table}
    BEGIN SELECT RAISE(IGNORE); END;
  `)
  assert.throws(run, error => error instanceof Error && error.status === undefined)
  assert.deepEqual(f.snapshot(), before)
  f.inspect.exec('DROP TRIGGER ignore_write')
}

function assertWatch(f, states) {
  const { report_watch: watches, report_watch_audit: audit } = f.snapshot()
  assert.deepEqual(watches.map(row => [row.operation_id, row.state]), [[operationId, states.at(-1)]])
  assert.deepEqual(audit.map(row => [row.operation_id, row.state]), states.map(state => [operationId, state]))
}

for (const table of ['report_watch', 'report_watch_scope', 'report_watch_audit']) {
  test(`ignored INSERT on ${table} rolls back a grouped start`, t => {
    const f = fixture(t)
    f.group()
    assertRollback(f, 'INSERT', table, () => f.write('start'))
    const started = f.write('start')
    assert.equal(started.operationId, operationId)
    assert.equal(started.state, 'waiting')
    assertWatch(f, ['waiting'])
    const after = f.snapshot()
    assert.deepEqual(after.report_watch_scope.map(row => [row.operation_id, row.binding]),
      [[operationId, after.report_watch[0].binding]])
    f.reopen()
    assert.deepEqual(f.write('start'), started)
    assert.deepEqual(f.snapshot(), after)
  })
}

const transitionWrites = [['UPDATE', 'report_watch'], ['INSERT', 'report_watch_audit']]
for (const [operation, table] of transitionWrites) {
  test(`ignored ${operation} on ${table} rolls back cancellation`, t => {
    const f = fixture(t)
    f.write('start')
    assertRollback(f, operation, table, () => f.write('cancel'))
    const cancelled = f.write('cancel')
    assertWatch(f, ['waiting', 'cancelled'])
    const after = f.snapshot()
    f.reopen()
    assert.deepEqual(f.write('cancel'), cancelled)
    assert.deepEqual(f.snapshot(), after)
  })

  test(`ignored ${operation} on ${table} rolls back expiry during read and cancellation`, t => {
    const f = fixture(t)
    const { revision } = f.control()
    f.write('start', revision)
    t.mock.timers.setTime(Date.parse(deadline))
    const cancel = () => f.write('cancel', revision)
    assertRollback(f, operation, table, f.watch)
    assertRollback(f, operation, table, cancel)
    assert.throws(cancel, stale)
    assertWatch(f, ['waiting', 'expired'])
    const after = f.snapshot()
    f.reopen()
    assert.equal(f.watch().finishedAt, deadline)
    assert.deepEqual(f.write('start'), f.watch())
    assert.deepEqual(f.snapshot(), after)
  })
}

for (const [operation, table, action, expire] of [
  ['INSERT', 'report_control', 'suspend'],
  ['INSERT', 'report_control_event', 'suspend'],
  ['UPDATE', 'report_control', 'resume'],
  ['INSERT', 'report_control_event', 'resume'],
  ['DELETE', 'report_recovery', 'suspend'],
  ...transitionWrites.flatMap(([operation, table]) =>
    [false, true].map(expire => [operation, table, 'suspend', expire])),
]) {
  test(`ignored ${operation} on ${table} rolls back ${action}${expire ? ' at expiry' : ''}`, t => {
    const f = fixture(t)
    if (table === 'report_recovery') {
      f.report(1)
      assert.equal(f.snapshot().report_recovery.length, 1)
    }
    f.write('start')
    if (action === 'resume') f.change('suspend', f.control().revision)
    if (expire) t.mock.timers.setTime(Date.parse(deadline))
    const initial = f.control()
    const change = () => f.change(action, initial.revision)
    assertRollback(f, operation, table, change)
    assert.deepEqual(f.control(), initial)
    const changed = change()
    assert.equal(changed.suspended, action === 'suspend')
    assert.deepEqual(changed.events.map(event => event.action),
      action === 'suspend' ? ['suspend'] : ['resume', 'suspend'])
    assertWatch(f, ['waiting', expire ? 'expired' : 'interrupted'])
    const after = f.snapshot()
    assert.deepEqual(after.report_recovery, [])
    assert.throws(() => f.write('cancel', initial.revision), stale)
    assert.throws(() => f.write('cancel', changed.revision), stale)
    assert.deepEqual(f.snapshot(), after)
    f.reopen()
    assert.deepEqual(f.control().events, changed.events)
    assert.equal(f.watch().operationId, operationId)
    assert.deepEqual(f.snapshot(), after)
  })
}
