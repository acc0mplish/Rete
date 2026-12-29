import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { createRegistry } from './registry.mjs'
import { admin, device, iso, pc, unavailable } from './tests/trust-rollout-fixture.mjs'

const spare = device('spare', 2)
const asset = { id: 'planned', name: 'Planned', site: 's1' }
const candidate = { id: asset.id, spkiSha256: 'f'.repeat(64) }
const holdTables = ['enrollment_hold_state', 'enrollment_hold_audit']
const reviewTables = ['enrollment_review', 'enrollment_review_audit']
const bindingTables = ['installation', 'used_certificate', 'assignment', 'enrollment_event']
const triggerConstraint = { code: 'ERR_SQLITE_ERROR', errcode: 1811 } // SQLITE_CONSTRAINT_TRIGGER

function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), 'rete-enrollment-hold-legacy-'))
  const path = join(directory, 'registry.sqlite')
  const db = new DatabaseSync(path)
  let registry
  function close() {
    registry?.close()
    registry = undefined
  }
  t.after(() => {
    close()
    db.close()
    rmSync(directory, { recursive: true, force: true })
  })
  function open(devices = [pc]) {
    close()
    registry = createRegistry({
      db: path, devices, members: [admin],
      organization: { id: 'org', label: 'Fleet' },
      sites: ['s1', 's2'].map(id => ({ id, label: id })),
      plannedAssets: [asset], enrollmentCandidates: [candidate],
    })
    return registry
  }
  const rows = table => db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all()
  return { db, open, close, rows, snapshot: tables => Object.fromEntries(tables.map(table => [table, rows(table)])) }
}

function changeHold(registry, action) {
  const { revision } = registry.enrollmentHold(admin)
  return registry.changeEnrollmentHold(admin, { action, revision })
}

function approval(registry) {
  const { revision, spkiSha256, state } = registry.enrollmentReview(admin, asset.id)
  assert.equal(state, 'pending')
  return { action: 'approve', revision, spkiSha256 }
}

test('paused SQLite rejects legacy enrollment writes and permits reports and retirement', async t => {
  const { db, open, rows, snapshot } = fixture(t)
  open([pc, spare])
  const registry = open()
  const paused = changeHold(registry, 'pause')
  assert.deepEqual([paused.paused, paused.sequence], [true, 1])
  approval(registry)
  assert.equal(rows('installation').find(row => row.id === spare.id).active, 0)

  const approve = db.prepare('UPDATE enrollment_review SET approved_by = ?, approved_at = ? WHERE id = ?')
  const bind = db.prepare(`
    INSERT INTO installation (id, generation, fingerprint, active) VALUES (?, ?, ?, 1)
    ON CONFLICT(id) DO UPDATE SET generation = excluded.generation,
      fingerprint = excluded.fingerprint, active = 1, sequence = 0,
      os = NULL, version = NULL, received_at = NULL
  `)
  const assign = db.prepare(`
    INSERT INTO assignment (id, site, generation, binding) VALUES (?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET site = excluded.site, generation = excluded.generation,
      binding = excluded.binding, version = 0, alias = NULL, "group" = NULL, owner = NULL
    WHERE site <> excluded.site OR generation <> excluded.generation
  `)
  const tables = [...holdTables, ...reviewTables, ...bindingTables]
  const before = snapshot(tables)
  for (const [name, write] of [
    ['approve candidate', () => approve.run(admin.id, iso(), asset.id)],
    ['install new device', () => bind.run('new-pc', 1, device('new-pc', 3).fingerprint)],
    ['replace installation', () => bind.run(pc.id, 2, device(pc.id, 4).fingerprint)],
    ['reactivate installation', () => bind.run(spare.id, 2, device(spare.id, 5).fingerprint)],
    ['move active assignment', () => assign.run(pc.id, 's2', pc.generation, randomUUID())],
  ]) {
    await t.test(name, () => {
      db.exec('SAVEPOINT legacy_write')
      try {
        assert.throws(write, triggerConstraint)
        assert.deepEqual(snapshot(tables), before)
        assert.deepEqual(registry.enrollmentHold(admin), paused)
      } finally {
        db.exec('ROLLBACK TO legacy_write; RELEASE legacy_write')
      }
    })
  }

  assert.equal(db.prepare('UPDATE installation SET sequence = sequence + 1 WHERE id = ?').run(pc.id).changes, 1)
  assert.equal(rows('installation').find(row => row.id === pc.id).sequence, 1)
  const retired = open([])
  assert.equal(rows('installation').find(row => row.id === pc.id).active, 0)
  assert.equal(rows('assignment').some(row => row.id === pc.id), false)
  assert.deepEqual(rows('enrollment_event').slice(before.enrollment_event.length).map(row => [row.id, row.kind]),
    [[pc.id, 'retired']])
  assert.equal(retired.enrollmentHold(admin).paused, true)
  assert.deepEqual(snapshot([...holdTables, ...reviewTables]),
    Object.fromEntries([...holdTables, ...reviewTables].map(table => [table, before[table]])))
})

test('registry refuses to reopen after simultaneous loss of all enrollment hold objects', t => {
  const { db, open, close, rows, snapshot } = fixture(t)
  const registry = open()
  registry.enrollmentReview(admin, asset.id, approval(registry))
  assert.equal(changeHold(registry, 'pause').paused, true)
  assert.deepEqual(rows('enrollment_hold_audit').map(row => [row.sequence, row.action, row.approved]), [[1, 'pause', 1]])
  const evidenceTables = ['organization', ...reviewTables, ...bindingTables]
  const before = snapshot(evidenceTables)
  close()

  db.exec(`
    BEGIN;
    DROP TABLE enrollment_hold_state;
    DROP TABLE enrollment_hold_audit;
    DROP INDEX enrollment_hold_marker;
    COMMIT;
  `)
  const damagedSchema = rows('sqlite_schema')
  assert.throws(() => open(), unavailable)
  assert.deepEqual(rows('sqlite_schema'), damagedSchema)
  assert.deepEqual(snapshot(evidenceTables), before)
})

test('intact pause survives registry restart and resume requires a fresh approval', t => {
  const { open, rows, snapshot } = fixture(t)
  const initial = open()
  const stale = approval(initial)
  assert.equal(initial.enrollmentReview(admin, asset.id, stale).state, 'approved')
  const paused = changeHold(initial, 'pause')
  const tables = [...holdTables, ...reviewTables]
  const before = snapshot(tables)

  const restarted = open()
  assert.deepEqual(restarted.enrollmentHold(admin), { ...paused, scopeRevision: restarted.me(admin).scopeRevision })
  assert.deepEqual(snapshot(tables), before)
  approval(restarted)
  const resumed = changeHold(restarted, 'resume')
  assert.deepEqual([resumed.paused, resumed.sequence, resumed.approved], [false, 2, 0])
  const afterResume = snapshot(tables)
  assert.deepEqual(afterResume.enrollment_review_audit, before.enrollment_review_audit)
  assert.deepEqual(afterResume.enrollment_hold_audit.slice(0, -1), before.enrollment_hold_audit)
  assert.deepEqual(afterResume.enrollment_hold_audit.map(row => [row.sequence, row.action, row.approved]),
    [[1, 'pause', 1], [2, 'resume', 0]])
  assert.throws(() => restarted.enrollmentReview(admin, asset.id, stale),
    { status: 409, code: 'stale-enrollment-review' })
  assert.deepEqual(snapshot(tables), afterResume)

  assert.equal(restarted.enrollmentReview(admin, asset.id, approval(restarted)).state, 'approved')
  assert.equal(restarted.enrollmentHold(admin).approved, 1)
  const audit = rows('enrollment_review_audit')
  assert.deepEqual(audit.slice(0, -1), before.enrollment_review_audit)
  assert.equal(audit.at(-1).action, 'approve')
  assert.deepEqual(snapshot(holdTables),
    Object.fromEntries(holdTables.map(table => [table, afterResume[table]])))
})
