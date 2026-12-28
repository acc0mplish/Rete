import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { createRegistry } from './registry.mjs'

const admin = { id: 'admin', role: 'admin', label: 'Admin', issuer: 'issuer', subject: 'a', sites: [] }
const viewer = { ...admin, id: 'viewer', role: 'viewer', subject: 'v', sites: ['s1'] }
const pc = { id: 'pc1', name: 'PC 1', site: 's1', generation: 1, fingerprint: 'a'.repeat(64) }
const start = Date.parse('2026-01-01T00:00:00.000Z')
const expiresAt = '2026-02-01T00:00:00.000Z'
const nextExpiry = '2026-03-01T00:00:00.000Z'
const forbidden = { status: 403, code: 'forbidden' }
const stale = { status: 409, code: 'invalid-sequence' }

function fixture(t) {
  t.mock.timers.enable({ apis: ['Date'], now: start })
  const dir = mkdtempSync(join(tmpdir(), 'rete-report-certificate-'))
  const db = join(dir, 'registry.sqlite')
  let registry
  let inspect
  let device = pc
  t.after(() => {
    inspect?.close()
    registry?.close()
    rmSync(dir, { recursive: true, force: true })
  })
  function open() {
    return createRegistry({
      db, devices: device ? [device] : [], organization: { id: 'org', label: 'Organization' },
      sites: [{ id: 's1', label: 'Site 1' }, { id: 's2', label: 'Site 2' }], members: [admin, viewer],
    })
  }
  registry = open()
  inspect = new DatabaseSync(db)
  return {
    inspect,
    reopen(nextDevice = device, beforeOpen = () => {}) {
      registry.close()
      registry = undefined
      device = nextDevice
      beforeOpen()
      registry = open()
    },
    report(sequence, expiry, source = device) {
      const body = { id: source.id, generation: source.generation, sequence, os: 'linux', version: `1.0.${sequence}` }
      return expiry === undefined
        ? registry.report(source.fingerprint, body)
        : registry.report(source.fingerprint, body, expiry)
    },
    detail: (member = admin) => registry.detail(member, pc.id).device,
    selected: (member = admin, policy = false, history = false, desktop = false) =>
      registry.detail(member, pc.id, policy, history, desktop, true).device,
    list: member => registry.list(member, new URLSearchParams()).items,
    suspend() {
      const { revision } = registry.detail(admin, pc.id).device.reportControl
      registry.controlReport(admin, pc.id, { action: 'suspend', revision })
    },
    rows: () => inspect.prepare('SELECT * FROM report_certificate ORDER BY binding').all(),
  }
}

function assertEvidence(f, expiry, row = f.selected()) {
  assert.deepEqual(row.reportCertificate, {
    receivedAt: row.lastReportAt,
    expiresAt: expiry,
    asOf: new Date().toISOString(),
  })
  assert.equal(new Date(row.lastReportAt).toISOString(), row.lastReportAt)
}

test('certificate evidence is opt-in, admin-only and independent of other detail options', t => {
  const f = fixture(t)
  assert.equal(f.selected().reportCertificate, null)
  assert.deepEqual(f.report(1, expiresAt), { accepted: true })
  t.mock.timers.setTime(start + 1_000)
  const selected = f.selected()
  assert.equal(selected.lastReportAt, new Date(start).toISOString())
  assertEvidence(f, expiresAt, selected)
  assertEvidence(f, expiresAt, f.selected(admin, true, true, true))
  assert.throws(() => f.selected(viewer), forbidden)
  assert.throws(() => f.selected({ ...viewer, role: 'admin' }), forbidden)
  for (const member of [admin, viewer]) {
    assert.equal(Object.hasOwn(f.detail(member), 'reportCertificate'), false)
    const [row] = f.list(member)
    assert.equal(Object.hasOwn(row, 'reportCertificate'), false)
  }
})

test('reopening a pre-certificate database preserves accepted reports without inferring evidence', t => {
  const f = fixture(t)
  assert.deepEqual(f.report(1), { accepted: true })
  const before = f.detail()
  f.reopen(pc, () => f.inspect.exec('DROP TABLE IF EXISTS report_certificate'))
  const after = f.detail()
  for (const detail of [before, after]) {
    assert.match(detail.editVersion, /^[a-f0-9]{64}$/)
    assert.match(detail.reportControl.revision, /^[a-f0-9]{64}$/)
  }
  assert.notEqual(after.editVersion, before.editVersion)
  assert.notEqual(after.reportControl.revision, before.reportControl.revision)
  assert.deepEqual(after, {
    ...before,
    editVersion: after.editVersion,
    reportControl: { ...before.reportControl, revision: after.reportControl.revision },
  })
  assert.equal(f.selected().reportCertificate, null)
  assert.deepEqual(f.rows(), [])
  assert.throws(() => f.report(1, expiresAt), stale)
  assert.deepEqual(f.report(2, expiresAt), { accepted: true })
  assertEvidence(f, expiresAt)
  f.reopen()
  assertEvidence(f, expiresAt)
})

test('only the latest accepted sequence supplies evidence, and legacy reports clear it', t => {
  const f = fixture(t)
  f.report(1, expiresAt)
  t.mock.timers.setTime(start + 1_000)
  assert.deepEqual(f.report(3, nextExpiry), { accepted: true })
  assert.equal(f.selected().lastReportAt, new Date(start + 1_000).toISOString())
  assertEvidence(f, nextExpiry)
  const [row] = f.rows()
  assert.equal(row.sequence, 3)
  const original = f.rows()
  for (const sequence of [2, 3]) assert.throws(() => f.report(sequence, expiresAt), stale)
  assert.throws(() => f.report(4, expiresAt, { ...pc, fingerprint: 'c'.repeat(64) }), forbidden)
  assert.deepEqual(f.rows(), original)
  assertEvidence(f, nextExpiry)
  assert.deepEqual(f.report(4), { accepted: true })
  assert.equal(f.selected().reportCertificate, null)
  assert.deepEqual(f.rows(), [])
  assert.deepEqual(f.report(5), { accepted: true })
})

test('suspended devices retain historical evidence and reject new reports', t => {
  const f = fixture(t)
  f.report(1, expiresAt)
  f.suspend()
  t.mock.timers.setTime(Date.parse(nextExpiry))
  assert.equal(f.detail().reportControl.suspended, true)
  assert.throws(() => f.report(2, nextExpiry), forbidden)
  assertEvidence(f, expiresAt)
  assert.equal(f.rows()[0].sequence, 1)
})

test('move, replacement and retirement remove previous binding evidence', t => {
  const f = fixture(t)
  f.report(1, expiresAt)
  const oldBinding = f.rows()[0].binding
  const moved = { ...pc, site: 's2' }
  f.reopen(moved)
  assert.equal(f.selected().reportCertificate, null)
  assert.deepEqual(f.rows(), [])
  assert.throws(() => f.report(1, expiresAt), stale)
  assert.deepEqual(f.report(2, expiresAt), { accepted: true })
  assert.notEqual(f.rows()[0].binding, oldBinding)
  const replaced = { ...moved, generation: 2, fingerprint: 'b'.repeat(64) }
  f.reopen(replaced)
  assert.equal(f.selected().reportCertificate, null)
  assert.deepEqual(f.rows(), [])
  assert.throws(() => f.report(3, expiresAt, moved), forbidden)
  assert.deepEqual(f.report(1, nextExpiry), { accepted: true })
  assertEvidence(f, nextExpiry)
  f.reopen(null)
  assert.deepEqual(f.rows(), [])
  assert.throws(() => f.selected(), { status: 404, code: 'not-found' })
})

for (const [column, corrupt] of [
  ['sequence', 2],
  ['received_at', '2000-01-01T00:00:00.000Z'],
  ['expires_at', '2026-02-01T00:00:00Z'],
]) {
  test(`opted-in detail rejects corrupt ${column} in SQLite`, t => {
    const f = fixture(t)
    f.report(1, expiresAt)
    f.inspect.prepare(`UPDATE report_certificate SET ${column} = ?`).run(corrupt)
    assert.equal(Object.hasOwn(f.detail(), 'reportCertificate'), false)
    assert.throws(() => f.selected(viewer), forbidden)
    assert.throws(() => f.selected(), { status: 503, code: 'unavailable' })
  })
}

for (const event of ['INSERT', 'UPDATE']) {
  for (const [fault, mutation] of [
    ['deletion', 'DELETE FROM report_certificate WHERE binding = NEW.binding'],
    ['expiry change', `UPDATE report_certificate SET expires_at = '${expiresAt}' WHERE binding = NEW.binding`],
  ]) {
    testReportRollback(`certificate ${fault} after ${event}`, `${event} ON report_certificate`,
      mutation, event === 'INSERT' ? undefined : expiresAt, nextExpiry)
  }
}

testReportRollback('certificate expiry change during history insert', 'INSERT ON report_history',
  `UPDATE report_certificate SET expires_at = '${expiresAt}' WHERE binding = NEW.binding`, expiresAt, nextExpiry)
testReportRollback('certificate reinsertion after internal report clears evidence', 'INSERT ON report_history',
  `INSERT INTO report_certificate (binding, sequence, received_at, expires_at)
    VALUES (NEW.binding, NEW.sequence, NEW.received_at, '${expiresAt}')`,
  expiresAt, undefined)
testReportRollback('installation sequence change during history insert', 'INSERT ON report_history',
  `UPDATE installation SET sequence = NEW.sequence + 1 WHERE id = '${pc.id}'`, expiresAt, undefined)

function testReportRollback(name, trigger, mutation, priorExpiry, expiry) {
  test(`SQLite ${name} rolls back report acceptance`, t => {
    const f = fixture(t)
    assert.deepEqual(f.report(1, priorExpiry), { accepted: true })
    t.mock.timers.setTime(start + 1_000)
    const before = f.selected(admin, true, true)
    const rows = f.rows()
    const history = f.inspect.prepare('SELECT * FROM report_history ORDER BY sequence')
    const reports = history.all()

    f.inspect.exec(`CREATE TRIGGER mutate_report AFTER ${trigger} BEGIN ${mutation}; END;`)
    assert.throws(() => f.report(2, expiry), { status: 503, code: 'unavailable' })
    assert.deepEqual(f.selected(admin, true, true), before)
    assert.deepEqual(f.rows(), rows)
    assert.deepEqual(history.all(), reports)

    f.inspect.exec('DROP TRIGGER mutate_report')
    assert.deepEqual(f.report(2, expiry), { accepted: true })
    assert.deepEqual(history.all().map(row => row.sequence), [1, 2])
    if (expiry === undefined) assert.equal(f.selected().reportCertificate, null)
    else assertEvidence(f, expiry)
  })
}

test('invalid internal certificate times leave the report transaction intact', t => {
  const f = fixture(t)
  f.report(1, expiresAt)
  const before = f.selected()
  const rows = f.rows()
  for (const value of [
    null, 1, 'invalid', '2026-02-01T00:00:00Z', '2026-02-30T00:00:00.000Z', '+010000-01-01T00:00:00.000Z',
  ]) {
    assert.throws(() => f.report(2, value))
    assert.deepEqual(f.selected(), before)
    assert.deepEqual(f.rows(), rows)
  }
  assert.deepEqual(f.report(2, nextExpiry), { accepted: true })
  assertEvidence(f, nextExpiry)
})

for (const [operation, events, fault, expiry] of [
  ['initial insert', ['INSERT'], 'IGNORE', nextExpiry],
  ['replacement', ['INSERT', 'UPDATE'], 'IGNORE', nextExpiry],
  ['failed replacement', ['INSERT', 'UPDATE'], "ABORT, 'blocked'", nextExpiry],
  ['clearing', ['DELETE'], 'IGNORE', undefined],
]) {
  test(`SQLite fault during certificate ${operation} rolls back report acceptance`, t => {
    const f = fixture(t)
    if (operation !== 'initial insert') f.report(1, expiresAt)
    t.mock.timers.setTime(start + 1_000)
    const before = f.selected()
    const rows = f.rows()
    const history = () => f.inspect.prepare('SELECT * FROM report_history ORDER BY sequence').all()
    const reports = history()
    for (const event of events) {
      f.inspect.exec(`CREATE TRIGGER block_certificate_${event} BEFORE ${event} ON report_certificate
        BEGIN SELECT RAISE(${fault}); END;`)
    }
    assert.throws(() => f.report(2, expiry))
    assert.deepEqual(f.selected(), before)
    assert.deepEqual(f.rows(), rows)
    assert.deepEqual(history(), reports)
    for (const event of events) f.inspect.exec(`DROP TRIGGER block_certificate_${event}`)
    assert.deepEqual(f.report(2, expiry), { accepted: true })
    if (expiry) assertEvidence(f, expiry)
    else assert.equal(f.selected().reportCertificate, null)
  })
}
