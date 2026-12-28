import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { createRegistry } from './registry.mjs'
import { actorHash } from './registry/receipts.mjs'

const admin = { id: 'admin', label: 'Admin', issuer: 'synthetic', subject: 'admin', role: 'admin', sites: [] }
const confirmer = { ...admin, id: 'confirming-admin', subject: 'confirming-admin' }
const viewer = { ...admin, id: 'viewer', subject: 'viewer', role: 'viewer', sites: ['north'] }
const device = { id: 'pc1', name: 'Test PC', site: 'north', generation: 1, fingerprint: 'a'.repeat(64) }
const time = step => new Date(Date.UTC(2026, 0, 1, 0, 0, 0, step)).toISOString()
const unavailable = { status: 503, code: 'unavailable' }
const forbidden = { status: 403, code: 'forbidden' }
const stale = { status: 409, code: 'invalid-sequence' }

function fixture(t) {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse(time(100)) })
  const dir = mkdtempSync(join(tmpdir(), 'rete-field-return-'))
  const db = join(dir, 'registry.sqlite')
  const sql = new DatabaseSync(db)
  let registry
  t.after(() => {
    registry?.close()
    sql.close()
    rmSync(dir, { recursive: true, force: true })
  })
  function open(devices = [device], members = [admin, confirmer, viewer]) {
    registry?.close()
    registry = undefined
    registry = createRegistry({
      db, devices, members,
      organization: { id: 'org', label: 'Test organization' },
      sites: [{ id: device.site, label: 'North' }, { id: 'south', label: 'South' }],
    })
  }
  open()

  const plain = (member = admin) => registry.detail(member, device.id).device
  const rows = table => sql.prepare(`SELECT * FROM ${table}`).all()
  return {
    sql, open, rows, plain,
    close() {
      registry.close()
      registry = undefined
    },
    setTime(step) {
      t.mock.timers.setTime(Date.parse(time(step)))
    },
    read(member = admin) {
      return registry.detail(member, device.id, false, false, false, false, false, true).device
    },
    control(action, revision = plain().reportControl.revision) {
      return registry.controlReport(admin, device.id, { action, revision })
    },
    recovery(action, member = admin) {
      const { revision, controlRevision } = registry.fieldRecovery(member, device.id)
      registry.fieldRecovery(member, device.id, { action, revision, controlRevision })
    },
    report(sequence, installation = device) {
      return registry.report(installation.fingerprint, {
        id: installation.id, generation: installation.generation, sequence, os: 'linux', version: '1.2.3',
      })
    },
    snapshot() {
      return ['installation', 'report_history', 'report_control', 'report_control_event',
        'field_return', 'field_return_receipt', 'field_return_access'].map(rows)
    },
  }
}

function accepted(f, sequence) {
  assert.deepEqual(f.report(sequence), { accepted: true })
}

function resumeWithRequest(f, confirmedAt = null) {
  f.control('suspend')
  f.recovery('request')
  if (confirmedAt !== null) {
    f.setTime(confirmedAt)
    f.recovery('confirm', confirmer)
  }
  f.control('resume')
}

test('only opt-in administrator detail audits reads, including null projections', t => {
  const f = fixture(t)
  assert.equal(Object.hasOwn(f.plain(), 'fieldReturn'), false)
  assert.equal(Object.hasOwn(f.plain(viewer), 'fieldReturn'), false)
  assert.throws(() => f.read({ ...viewer, role: 'admin' }), forbidden)
  assert.throws(() => f.read(null), { status: 401, code: 'unauthenticated' })
  assert.deepEqual(f.rows('field_return_access'), [])

  assert.equal(f.read().fieldReturn, null)
  assert.equal(f.read(confirmer).fieldReturn, null)
  const audit = f.sql.prepare('SELECT * FROM field_return_access ORDER BY rowid').all()
  const { binding } = f.rows('assignment')[0]
  assert.ok(binding)
  assert.deepEqual(audit.map(row => ({ ...row })), [admin, confirmer].map(member => ({
    actor_hash: actorHash(member), id: device.id, generation: device.generation,
    binding, control_revision: 0, recorded_at: time(100),
  })))
  f.sql.prepare('DELETE FROM enrollment_exception_admin WHERE id = ?').run(admin.id)
  assert.throws(() => f.read(), forbidden)
  assert.equal(f.rows('field_return_access').length, 2)
})

test('unconfirmed recovery retains the first acceptance across clock rollback, pruning and restart', t => {
  const f = fixture(t)
  accepted(f, 3)
  f.control('suspend')
  assert.throws(() => f.report(7), forbidden)
  f.recovery('request')
  assert.equal(f.read().fieldReturn, null)
  f.setTime(90)
  f.control('resume')
  const pending = { requestedAt: time(100), confirmedAt: null, resumedAt: time(90), firstReport: null }
  assert.deepEqual(f.read().fieldReturn, pending)
  assert.deepEqual(f.rows('field_return_receipt'), [])
  assert.throws(() => f.report(3), stale)
  assert.deepEqual(f.read().fieldReturn, pending)

  f.setTime(80)
  accepted(f, 7)
  const received = { ...pending, firstReport: { sequence: 7, receivedAt: time(80) } }
  assert.deepEqual(f.read().fieldReturn, received)
  f.setTime(70)
  accepted(f, 10)
  assert.deepEqual(f.read().fieldReturn, received)
  for (let sequence = 11; sequence <= 28; sequence++) accepted(f, sequence)
  const full = f.read()
  assert.equal(full.recentReports.length, 20)
  assert.equal(full.recentReports.at(-1).sequence, 7)
  assert.deepEqual(full.fieldReturn, received)
  accepted(f, 29)
  f.open()

  const after = f.read()
  assert.deepEqual(after.recentReports.map(row => row.sequence),
    Array.from({ length: 20 }, (_, index) => 29 - index))
  assert.deepEqual(after.fieldReturn, received)
  assert.equal(f.rows('field_return_receipt').length, 1)
  assert.equal(f.sql.prepare('DELETE FROM field_return_receipt').run().changes, 1)
  assert.throws(() => f.read(), unavailable)
})

test('confirmation survives restart, then a new suspension and rebinding isolate the old round', t => {
  const f = fixture(t)
  resumeWithRequest(f, 95)
  accepted(f, 2)
  f.open()
  assert.deepEqual(f.read().fieldReturn, {
    requestedAt: time(100), confirmedAt: time(95), resumedAt: time(95),
    firstReport: { sequence: 2, receivedAt: time(95) },
  })
  f.control('suspend')
  assert.equal(f.read().fieldReturn, null)
  f.control('resume')
  assert.equal(f.read().fieldReturn, null)
  assert.equal(f.rows('field_return').filter(row => row.binding !== '').length, 2)
  accepted(f, 5)
  assert.equal(f.read().fieldReturn, null)

  resumeWithRequest(f)
  assert.notEqual(f.read().fieldReturn, null)
  const replacement = { ...device, generation: 2, fingerprint: 'b'.repeat(64) }
  f.open([replacement])
  assert.equal(f.read().fieldReturn, null)
  assert.deepEqual(f.report(1, replacement), { accepted: true })
  assert.equal(f.read().fieldReturn, null)
})

test('legacy cutoff stays fixed across restart and permits only pre-migration resumes to lack a row', t => {
  const f = fixture(t)
  resumeWithRequest(f)
  f.close()
  const tables = f.sql.prepare(`
    SELECT name FROM sqlite_schema WHERE type = 'table' AND name GLOB 'field_return*'
  `).all()
  for (const { name } of tables.reverse()) f.sql.exec(`DROP TABLE "${name.replaceAll('"', '""')}"`)
  f.open()
  const boundary = () => f.sql.prepare(
    "SELECT control_sequence FROM field_return WHERE binding = ''",
  ).get().control_sequence
  const legacyMax = f.sql.prepare('SELECT MAX(sequence) AS value FROM report_control_event').get().value
  assert.ok(legacyMax > 0)
  assert.equal(boundary(), legacyMax)
  assert.equal(f.read().fieldReturn, null)
  accepted(f, 4)
  assert.equal(f.read().fieldReturn, null)

  resumeWithRequest(f)
  assert.equal(f.rows('field_return').filter(row => row.binding !== '').length, 1)
  assert.equal(f.read().fieldReturn.firstReport, null)
  assert.equal(f.sql.prepare("DELETE FROM field_return WHERE binding <> ''").run().changes, 1)
  f.open()
  assert.equal(boundary(), legacyMax)
  const before = f.snapshot()
  assert.throws(() => f.read(), unavailable)
  assert.throws(() => f.report(8), unavailable)
  assert.deepEqual(f.snapshot(), before)
})

for (const [name, corruption] of [
  ['timestamp differs', `UPDATE report_history SET received_at = '${time(99)}' WHERE sequence = 7`],
  ['report is missing', 'DELETE FROM report_history WHERE sequence = 7'],
]) {
  test(`resume rejects the pre-suspension baseline when its ${name}`, t => {
    const f = fixture(t)
    accepted(f, 7)
    const { revision } = f.control('suspend')
    f.recovery('request')
    assert.equal(f.sql.prepare(corruption).run().changes, 1)
    const before = f.snapshot()
    assert.throws(() => f.control('resume', revision), unavailable)
    assert.deepEqual(f.snapshot(), before)
  })

  test(`pending field return rejects a damaged pre-suspension baseline when its ${name}`, t => {
    const f = fixture(t)
    accepted(f, 7)
    f.setTime(110)
    resumeWithRequest(f)
    assert.equal(f.read().fieldReturn.firstReport, null)
    assert.equal(f.sql.prepare(corruption).run().changes, 1)
    const before = f.snapshot()
    assert.throws(() => f.read(), unavailable)
    assert.deepEqual(f.snapshot(), before)
    assert.throws(() => f.report(10), unavailable)
    assert.deepEqual(f.snapshot(), before)
  })
}

test('a new report cannot prune a damaged first acceptance out of a full history', t => {
  const f = fixture(t)
  accepted(f, 7)
  resumeWithRequest(f)
  for (let sequence = 10; sequence <= 29; sequence++) accepted(f, sequence)
  assert.equal(f.read().recentReports.at(-1).sequence, 10)
  assert.equal(f.sql.prepare('UPDATE report_history SET received_at = ? WHERE sequence = 10')
    .run(time(99)).changes, 1)
  const before = f.snapshot()
  assert.throws(() => f.report(30), unavailable)
  assert.deepEqual(f.snapshot(), before)
})

for (const latest of [10, 30]) {
  const retention = latest === 10 ? 'before' : 'after'
  test(`detail and report reject a changed baseline ${retention} pruning the first acceptance`, t => {
    const f = fixture(t)
    accepted(f, 7)
    resumeWithRequest(f)
    for (let sequence = 10; sequence <= latest; sequence++) accepted(f, sequence)
    const detail = f.read()
    assert.equal(detail.fieldReturn.firstReport.sequence, 10)
    assert.equal(detail.recentReports.at(-1).sequence, latest === 10 ? 7 : 11)
    assert.equal(f.sql.prepare('UPDATE field_return SET base_sequence = 8 WHERE base_sequence = 7')
      .run().changes, 1)
    const before = f.snapshot()
    assert.throws(() => f.read(), unavailable)
    assert.deepEqual(f.snapshot(), before)
    assert.throws(() => f.report(latest + 1), unavailable)
    assert.deepEqual(f.snapshot(), before)
  })
}

test('pending field return allows no reports initially and after a site move retains the sequence', t => {
  const f = fixture(t)
  resumeWithRequest(f)
  assert.equal(f.read().fieldReturn.firstReport, null)
  accepted(f, 7)
  const { binding } = f.rows('assignment')[0]
  f.open([{ ...device, site: 'south' }])
  assert.notEqual(f.rows('assignment')[0].binding, binding)
  const saved = f.rows('installation')[0]
  assert.equal(saved.sequence, 7)
  assert.equal(saved.received_at, null)
  assert.deepEqual(f.rows('report_history'), [])
  resumeWithRequest(f)
  assert.equal(f.read().fieldReturn.firstReport, null)
})

for (const [name, corruption] of [
  ['recovery audit missing', "DELETE FROM field_recovery_audit WHERE action = 'request'"],
  ['recovery event time differs', `UPDATE field_recovery_event SET recorded_at = '${time(99)}'`],
  ['resume event time differs', `UPDATE report_control_event SET recorded_at = '${time(99)}' WHERE action = 'resume'`],
  ['first acceptance time differs', `UPDATE report_history SET received_at = '${time(99)}' WHERE sequence = 7`],
  ['first acceptance is missing from a short history', 'DELETE FROM report_history WHERE sequence = 7'],
  ['first acceptance is missing within a full history', `
    UPDATE report_history SET sequence = 6 WHERE sequence = 7
  `],
]) {
  test(`opt-in detail returns unavailable when ${name}`, t => {
    const f = fixture(t)
    accepted(f, 3)
    resumeWithRequest(f)
    accepted(f, 7)
    accepted(f, 9)
    if (name.includes('full history')) {
      for (let sequence = 10; sequence <= 27; sequence++) accepted(f, sequence)
      assert.equal(f.rows('report_history').length, 20)
    }
    assert.equal(f.sql.prepare(corruption).run().changes, 1)
    const before = f.snapshot()
    assert.equal(Object.hasOwn(f.plain(), 'fieldReturn'), false)
    assert.throws(() => f.read(), unavailable)
    assert.deepEqual(f.snapshot(), before)
  })
}

for (const [table, operation, action, retry] of [
  ['field_return', 'INSERT', f => f.control('resume'), f => {
    assert.equal(f.control('resume').suspended, false)
    assert.equal(f.read().fieldReturn.firstReport, null)
  }],
  ['field_return', 'UPDATE', f => f.report(7), f => accepted(f, 7)],
  ['field_return_receipt', 'INSERT', f => f.report(7), f => accepted(f, 7)],
  ['field_return_access', 'INSERT', f => f.read(), f => {
    assert.notEqual(f.read().fieldReturn, null)
  }],
]) {
  test(`ignored ${operation} on ${table} rolls back the enclosing transaction`, t => {
    const f = fixture(t)
    accepted(f, 3)
    f.control('suspend')
    f.recovery('request')
    if (table !== 'field_return' || operation !== 'INSERT') f.control('resume')
    const before = f.snapshot()
    f.sql.exec(`
      CREATE TRIGGER ignore_field_return_write BEFORE ${operation} ON ${table}
      BEGIN SELECT RAISE(IGNORE); END;
    `)
    assert.throws(() => action(f), unavailable)
    assert.deepEqual(f.snapshot(), before)
    f.sql.exec('DROP TRIGGER ignore_field_return_write')
    retry(f)
  })
}

test('null detail rolls back if a trigger tampers with the persisted access actor', t => {
  const f = fixture(t)
  f.sql.exec(`
    CREATE TRIGGER rewrite_access_actor AFTER INSERT ON field_return_access
    BEGIN UPDATE field_return_access SET actor_hash = '${actorHash(confirmer)}'; END;
  `)
  const before = f.snapshot()
  assert.throws(() => f.read(), unavailable)
  assert.deepEqual(f.snapshot(), before)
})
