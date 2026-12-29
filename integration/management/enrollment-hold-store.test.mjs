import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { createRegistry } from './registry.mjs'

const admin = { id: 'admin', role: 'admin', label: 'Admin', issuer: 'issuer', subject: 'original', sites: [] }
const unavailable = { status: 503, code: 'unavailable' }

function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), 'rete-hold-store-'))
  const path = join(directory, 'fleet.sqlite')
  const db = new DatabaseSync(path)
  const registries = []
  t.after(() => {
    for (const registry of registries.reverse()) registry.close()
    db.close()
    rmSync(directory, { recursive: true, force: true })
  })
  function open(member = admin) {
    const registry = createRegistry({
      db: path,
      organization: { id: 'org', label: 'Organization' },
      sites: [{ id: 'seoul', label: 'Seoul' }],
      members: [member],
      devices: [],
    })
    registries.push(registry)
    return registry
  }
  return { db, open }
}

function change(registry, action) {
  const { revision } = registry.enrollmentHold(admin)
  return registry.changeEnrollmentHold(admin, { action, revision })
}

function stable({ scopeRevision, ...state }) {
  assert.match(scopeRevision, /^[0-9a-f]{64}$/u)
  return state
}

test('adopts a legacy organization without changing its row schema', t => {
  const { db, open } = fixture(t)
  db.exec(`
    CREATE TABLE organization (
      singleton INTEGER PRIMARY KEY CHECK (singleton = 1), id TEXT NOT NULL
    ) STRICT;
    INSERT INTO organization VALUES (1, 'org');
    CREATE TABLE installation (
      id TEXT PRIMARY KEY, generation INTEGER NOT NULL, fingerprint TEXT NOT NULL UNIQUE,
      active INTEGER NOT NULL CHECK (active IN (0, 1)), sequence INTEGER NOT NULL DEFAULT 0,
      os TEXT, version TEXT, received_at TEXT
    ) STRICT;
    CREATE TABLE used_certificate (fingerprint TEXT PRIMARY KEY) STRICT;
  `)
  const columns = db.prepare('PRAGMA table_info(organization)')
  const before = columns.all()
  const registry = open()
  const initial = stable(registry.enrollmentHold(admin))
  assert.deepEqual([initial.sequence, initial.paused, initial.changedAt], [0, false, null])
  assert.deepEqual(columns.all(), before)

  const observer = open()
  assert.deepEqual(stable(observer.enrollmentHold(admin)), initial)
  const paused = stable(change(registry, 'pause'))
  assert.equal(paused.sequence, 1)
  assert.deepEqual(stable(observer.enrollmentHold(admin)), paused)
  assert.deepEqual(stable(open().enrollmentHold(admin)), paused)
})

test('returning to the original admin configuration never restores retired handles', t => {
  const { open } = fixture(t)
  const first = open()
  const initial = first.enrollmentHold(admin)
  const alternate = { ...admin, subject: 'replacement' }
  const middle = open(alternate)
  const current = open()
  assert.throws(() => first.enrollmentHold(admin), { status: 403, code: 'forbidden' })
  assert.throws(() => middle.enrollmentHold(alternate), { status: 403, code: 'forbidden' })
  assert.throws(() => current.changeEnrollmentHold(admin, { action: 'pause', revision: initial.revision }),
    { status: 409, code: 'stale-review' })
  assert.equal(current.enrollmentHold(admin).sequence, 0)
})

for (const [label, sql] of [
  ['state and audit tables disappear', 'DROP TABLE enrollment_hold_state; DROP TABLE enrollment_hold_audit'],
  ['marker disappears', 'DROP INDEX enrollment_hold_marker'],
  ['first ledger entry disappears', 'DELETE FROM enrollment_hold_audit WHERE sequence = 1'],
  ['historical count changes', 'UPDATE enrollment_hold_audit SET proofs = proofs + 1 WHERE sequence = 1'],
  ['state timestamp changes', "UPDATE enrollment_hold_state SET changed_at = '2026-01-01T00:00:00.000Z'"],
]) {
  test(`live handle and restart fail closed when ${label}`, t => {
    const { db, open } = fixture(t)
    const registry = open()
    change(registry, 'pause')
    change(registry, 'resume')
    db.exec(sql)
    assert.throws(() => registry.enrollmentHold(admin), unavailable)
    assert.throws(() => open(), unavailable)
  })
}

for (const [label, trigger] of [
  ['ignores ledger append', `BEFORE INSERT ON enrollment_hold_audit BEGIN SELECT RAISE(IGNORE); END`],
  ['ignores state update', `BEFORE UPDATE ON enrollment_hold_state BEGIN SELECT RAISE(IGNORE); END`],
  ['rewrites historical event', `AFTER INSERT ON enrollment_hold_audit BEGIN
    UPDATE enrollment_hold_audit SET codes = codes + 1 WHERE sequence = 1;
  END`],
]) {
  test(`hold commit rolls back if a trigger ${label}`, t => {
    const { db, open } = fixture(t)
    const registry = open()
    const paused = change(registry, 'pause')
    const audit = db.prepare('SELECT * FROM enrollment_hold_audit ORDER BY sequence')
    const before = audit.all()
    db.exec(`CREATE TRIGGER hold_fault ${trigger}`)
    assert.throws(() => change(registry, 'resume'), unavailable)
    assert.deepEqual(audit.all(), before)
    assert.deepEqual(registry.enrollmentHold(admin), paused)
    db.exec('DROP TRIGGER hold_fault')
    assert.equal(change(registry, 'resume').sequence, 2)
  })
}
