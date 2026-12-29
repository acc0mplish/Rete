import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { createRegistry } from './registry.mjs'

const admin = { id: 'admin', label: 'Admin', issuer: 'synthetic', subject: 'admin', role: 'admin', sites: [] }
const viewer = { ...admin, id: 'viewer', subject: 'viewer', role: 'viewer', sites: ['north'] }
const device = { id: 'pc1', name: 'Test PC', site: 'north', generation: 1, fingerprint: 'a'.repeat(64) }
const start = Date.UTC(2026, 0, 1)
const time = seconds => new Date(start + seconds * 1000).toISOString()
const receipt = (generation, sequence, seconds) => ({ generation, sequence, receivedAt: time(seconds) })
const forbidden = { status: 403, code: 'forbidden' }
const stale = { status: 409, code: 'invalid-sequence' }

function fixture(t, devices = [device]) {
  t.mock.timers.enable({ apis: ['Date'], now: start })
  const directory = mkdtempSync(join(tmpdir(), 'rete-first-receipt-'))
  const db = join(directory, 'fleet.sqlite')
  let registry
  t.after(() => {
    registry?.close()
    rmSync(directory, { recursive: true, force: true })
  })
  function close() {
    registry?.close()
    registry = undefined
  }
  function open(configured = devices) {
    close()
    registry = createRegistry({
      db, devices: configured, members: [admin, viewer],
      organization: { id: 'org', label: 'Test organization' },
      sites: [{ id: 'north', label: 'North' }, { id: 'south', label: 'South' }],
    })
  }
  function sql(inspect) {
    const connection = new DatabaseSync(db)
    try {
      return inspect(connection)
    } finally {
      connection.close()
    }
  }
  const plain = (member = admin, id = device.id) => registry.detail(member, id).device
  open()
  return {
    open, close, sql, plain,
    setTime: seconds => t.mock.timers.setTime(start + seconds * 1000),
    read: (member = admin, id = device.id, includeFieldReturn = false) =>
      registry.detail(member, id, false, false, false, false, false, includeFieldReturn, true).device,
    list: () => registry.list(admin, new URLSearchParams({ limit: '100' })),
    report: (sequence, target = device) => registry.report(target.fingerprint, {
      id: target.id, generation: target.generation, sequence, os: 'linux', version: '1.2.3',
    }),
    control: action => registry.controlReport(admin, device.id, {
      action, revision: plain().reportControl.revision,
    }),
    requestFieldRecovery() {
      const { revision, controlRevision } = registry.fieldRecovery(admin, device.id)
      registry.fieldRecovery(admin, device.id, { action: 'request', revision, controlRevision })
    },
    rows: table => sql(connection => connection.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all()),
  }
}

function accept(f, sequence, target = device) {
  assert.deepEqual(f.report(sequence, target), { accepted: true })
}

test('synthetic preconfigured fleet reconciles 95 first receipts and 5 waiting devices', t => {
  const devices = Array.from({ length: 100 }, (_, index) => ({
    ...device, id: `pc-${index + 1}`, fingerprint: (index + 1).toString(16).padStart(64, '0'),
  }))
  const f = fixture(t, devices)
  const expected = new Map()
  for (const [index, target] of devices.entries()) {
    const sequence = index + 7
    f.setTime(index)
    if (index < 95) accept(f, sequence, target)
    expected.set(target.id, index < 95 ? receipt(target.generation, sequence, index) : null)
  }

  const page = f.list()
  assert.equal(page.total, 100)
  assert.equal(page.nextCursor, null)
  assert.deepEqual(page.items.map(row => row.id).sort(), devices.map(row => row.id).sort())
  assert.deepEqual(page.receiptCounts, { waiting: 5, suspendedEmpty: 0, received: 95, suspendedReceived: 0 })
  for (const row of page.items) {
    const first = expected.get(row.id)
    assert.equal(Object.hasOwn(row, 'firstReceipt'), false)
    assert.equal(row.lastReportAt, first?.receivedAt ?? null, row.id)
    const detail = f.read(admin, row.id)
    assert.deepEqual(detail.firstReceipt, first, row.id)
    assert.deepEqual(detail.recentReports.map(report => report.sequence), first ? [first.sequence] : [], row.id)
  }
  const bindings = new Map(f.rows('assignment').map(row => [row.id, row.binding]))
  const ledger = new Map(f.rows('first_receipt').map(row => [row.binding, {
    generation: row.generation, sequence: row.sequence, receivedAt: row.received_at,
  }]))
  assert.equal(ledger.size, 95)
  for (const [id, first] of expected) assert.deepEqual(ledger.get(bindings.get(id)) ?? null, first, id)
})

test('first receipt survives rollover, clock reversal and reopen, then follows the current binding', t => {
  const f = fixture(t)
  assert.equal(f.read().firstReceipt, null)
  f.setTime(30)
  accept(f, 7)
  const original = receipt(1, 7, 30)
  assert.deepEqual(f.read().firstReceipt, original)
  for (let sequence = 8; sequence <= 27; sequence++) {
    f.setTime(sequence)
    accept(f, sequence)
  }
  f.open()
  const retained = f.read()
  assert.deepEqual(retained.recentReports.map(row => row.sequence),
    Array.from({ length: 20 }, (_, index) => 27 - index))
  assert.equal(retained.lastReportAt, time(27))
  assert.deepEqual(retained.firstReceipt, original)

  const moved = { ...device, site: 'south' }
  f.open([moved])
  assert.equal(f.read().firstReceipt, null)
  assert.deepEqual(f.rows('first_receipt'), [])
  assert.throws(() => f.report(27, moved), stale)
  f.setTime(40)
  accept(f, 28, moved)
  assert.deepEqual(f.read().firstReceipt, receipt(1, 28, 40))

  const replacement = { ...moved, generation: 2, fingerprint: 'b'.repeat(64) }
  f.open([replacement])
  assert.equal(f.read().firstReceipt, null)
  assert.deepEqual(f.rows('first_receipt'), [])
  assert.throws(() => f.report(29, moved), forbidden)
  f.setTime(50)
  accept(f, 1, replacement)
  assert.deepEqual(f.read().firstReceipt, receipt(2, 1, 50))
})

test('suspension, field return and duplicate reports preserve the original binding receipt', t => {
  const f = fixture(t)
  accept(f, 3)
  const first = receipt(1, 3, 0)
  f.setTime(10)
  f.control('suspend')
  assert.throws(() => f.report(7), forbidden)
  assert.deepEqual(f.read().firstReceipt, first)
  f.requestFieldRecovery()
  f.control('resume')
  f.setTime(20)
  accept(f, 7)
  f.setTime(30)
  assert.throws(() => f.report(7), stale)
  const detail = f.read(admin, device.id, true)
  assert.deepEqual(detail.firstReceipt, first)
  assert.equal(detail.lastReportAt, time(20))
  assert.deepEqual(detail.fieldReturn.firstReport, { sequence: 7, receivedAt: time(20) })
  assert.equal(f.rows('first_receipt').length, 1)
})

test('reopening a pre-feature database does not infer a first receipt from existing reports', t => {
  const f = fixture(t)
  accept(f, 12)
  f.close()
  f.sql(db => db.exec('DROP TABLE first_receipt'))

  f.open()
  assert.equal(f.read().lastReportAt, time(0))
  assert.equal(f.read().firstReceipt, null)
  f.setTime(10)
  accept(f, 16)
  f.open()
  const detail = f.read()
  assert.equal(detail.lastReportAt, time(10))
  assert.deepEqual(detail.recentReports.map(row => row.sequence), [16, 12])
  assert.equal(detail.firstReceipt, null)
  assert.deepEqual(f.rows('first_receipt'), [])
})

test('first receipt is opt-in and restricted to configured administrators', t => {
  const f = fixture(t)
  for (const sequence of [null, 7]) {
    if (sequence !== null) accept(f, sequence)
    assert.equal(Object.hasOwn(f.plain(), 'firstReceipt'), false)
    assert.equal(Object.hasOwn(f.plain(viewer), 'firstReceipt'), false)
    assert.throws(() => f.read(viewer), forbidden)
    assert.throws(() => f.read({ ...viewer, role: 'admin' }), forbidden)
    assert.deepEqual(f.read().firstReceipt, sequence === null ? null : receipt(1, sequence, 0))
  }
})

test('ignored first receipt insert rolls back report acceptance and permits the same sequence on retry', t => {
  const f = fixture(t)
  const tables = ['installation', 'first_receipt', 'report_history', 'report_recovery']
  const snapshot = () => tables.map(f.rows)
  const before = snapshot()
  f.sql(db => db.exec(`
    CREATE TRIGGER ignore_first_receipt BEFORE INSERT ON first_receipt
    BEGIN SELECT RAISE(IGNORE); END;
  `))
  assert.throws(() => f.report(7), { message: 'Report write did not affect one row' })
  assert.deepEqual(snapshot(), before)
  const failed = f.read()
  assert.equal(failed.firstReceipt, null)
  assert.equal(failed.lastReportAt, null)
  assert.deepEqual(failed.recentReports, [])

  f.sql(db => db.exec('DROP TRIGGER ignore_first_receipt'))
  f.setTime(10)
  accept(f, 7)
  assert.deepEqual(f.read().firstReceipt, receipt(1, 7, 10))
})

test('extra first receipt inserted by a trigger rolls back the report and permits retry', t => {
  const f = fixture(t)
  const [{ binding }] = f.rows('assignment')
  const tables = ['installation', 'first_receipt', 'report_history', 'report_recovery']
  const snapshot = () => tables.map(f.rows)
  const before = snapshot()
  f.sql(db => db.exec(`
    CREATE TRIGGER insert_extra_first_receipt AFTER INSERT ON first_receipt
    WHEN NEW.binding <> 'unrelated-binding'
    BEGIN
      INSERT INTO first_receipt (binding, generation, sequence, received_at)
      VALUES ('unrelated-binding', NEW.generation, NEW.sequence, NEW.received_at);
    END;
  `))

  assert.throws(() => f.report(7), { status: 503, code: 'unavailable' })
  assert.deepEqual(snapshot(), before)

  f.sql(db => db.exec('DROP TRIGGER insert_extra_first_receipt'))
  f.setTime(10)
  accept(f, 7)
  assert.deepEqual(f.read().firstReceipt, receipt(1, 7, 10))
  assert.deepEqual(f.rows('first_receipt').map(row => row.binding), [binding])
})

const subsequentReceiptMutations = [
  ['deletes the receipt', 'DELETE FROM first_receipt WHERE binding = NEW.binding'],
  ['changes its sequence', 'UPDATE first_receipt SET sequence = 8 WHERE binding = NEW.binding'],
  ['changes its timestamp', `UPDATE first_receipt SET received_at = '${time(11)}' WHERE binding = NEW.binding`],
  ['changes its generation', 'UPDATE first_receipt SET generation = 2 WHERE binding = NEW.binding'],
  ['recreates a missing receipt', `
    INSERT INTO first_receipt (binding, generation, sequence, received_at)
    VALUES (NEW.binding, 1, NEW.sequence, NEW.received_at)
  `, true],
]

const activeBindingMutations = [
  ['deletes the organization', 'DELETE FROM organization WHERE singleton = 1'],
  ['changes the organization ID', "UPDATE organization SET id = 'other-org' WHERE singleton = 1"],
  ['deletes the active certificate history', `
    DELETE FROM used_certificate WHERE fingerprint = (
      SELECT installation.fingerprint FROM installation JOIN assignment USING (id, generation)
      WHERE assignment.binding = NEW.binding
    )
  `],
  ['suspends reporting', "UPDATE report_control SET suspended = 1 WHERE id = 'pc1' AND generation = 1"],
  ['changes only the report control revision', `
    UPDATE report_control SET revision = revision + 1 WHERE id = 'pc1' AND generation = 1
  `],
]

for (const [mutation, statement] of activeBindingMutations) {
  test(`subsequent report rolls back when a history trigger ${mutation}`, t => {
    const f = fixture(t)
    f.setTime(10)
    accept(f, 7)
    f.setTime(15)
    f.control('suspend')
    f.control('resume')
    const [control] = f.rows('report_control')
    assert.equal(control.suspended, 0)
    assert.ok(control.revision > 0)
    assert.deepEqual(f.rows('organization').map(row => row.id), ['org'])
    assert.deepEqual(f.rows('used_certificate').map(row => row.fingerprint), [device.fingerprint])

    const tables = [
      'organization', 'used_certificate', 'assignment', 'installation', 'report_control',
      'report_control_event', 'report_history', 'first_receipt', 'report_recovery',
      'field_return', 'field_return_receipt', 'report_certificate',
    ]
    const snapshot = () => tables.map(f.rows)
    f.setTime(20)
    const beforeDetail = f.read()
    const first = receipt(1, 7, 10)
    assert.deepEqual(beforeDetail.firstReceipt, first)
    const before = snapshot()
    const firstRows = f.rows('first_receipt')
    f.sql(db => db.exec(`
      CREATE TRIGGER mutate_active_binding AFTER INSERT ON report_history
      BEGIN
        ${statement};
      END;
    `))

    assert.throws(() => f.report(9), { status: 503, code: 'unavailable' })
    assert.deepEqual(snapshot(), before)
    assert.deepEqual(f.read(), beforeDetail)

    f.sql(db => db.exec('DROP TRIGGER mutate_active_binding'))
    f.setTime(30)
    accept(f, 9)
    const detail = f.read()
    assert.deepEqual(detail.firstReceipt, first)
    assert.deepEqual(f.rows('first_receipt'), firstRows)
    assert.equal(detail.lastReportAt, time(30))
    assert.deepEqual(detail.recentReports.map(({ sequence, receivedAt }) => ({ sequence, receivedAt })), [
      { sequence: 9, receivedAt: time(30) },
      { sequence: 7, receivedAt: time(10) },
    ])
  })
}

for (const [mutation, statement, missing] of subsequentReceiptMutations) {
  test(`subsequent report rolls back when a history trigger ${mutation}`, t => {
    const f = fixture(t)
    f.setTime(10)
    accept(f, 7)
    if (missing) f.sql(db => db.exec('DELETE FROM first_receipt'))

    const original = missing ? null : receipt(1, 7, 10)
    const tables = ['installation', 'first_receipt', 'report_history', 'report_recovery']
    const snapshot = () => tables.map(f.rows)
    const before = snapshot()
    f.setTime(20)
    const beforeDetail = f.read()
    assert.deepEqual(beforeDetail.firstReceipt, original)
    assert.equal(beforeDetail.lastReportAt, time(10))
    assert.deepEqual(beforeDetail.recentReports.map(row => row.sequence), [7])

    f.sql(db => db.exec(`
      CREATE TRIGGER mutate_first_receipt AFTER INSERT ON report_history
      BEGIN
        ${statement};
      END;
    `))
    assert.throws(() => f.report(9), { status: 503, code: 'unavailable' })
    assert.deepEqual(snapshot(), before)
    assert.deepEqual(f.read(), beforeDetail)

    f.sql(db => db.exec('DROP TRIGGER mutate_first_receipt'))
    f.setTime(30)
    accept(f, 9)
    const detail = f.read()
    assert.deepEqual(detail.firstReceipt, original)
    assert.deepEqual(f.rows('first_receipt'), before[1])
    assert.equal(detail.lastReportAt, time(30))
    assert.deepEqual(detail.recentReports.map(({ sequence, receivedAt }) => ({ sequence, receivedAt })), [
      { sequence: 9, receivedAt: time(30) },
      { sequence: 7, receivedAt: time(10) },
    ])
  })
}
