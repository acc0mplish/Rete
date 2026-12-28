import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { createRegistry } from './registry.mjs'

const unavailable = { status: 503, code: 'unavailable' }
const device = { id: 'pc-a', name: 'First', site: 's1', generation: 1, fingerprint: 'a'.repeat(64) }
const retiring = { ...device, id: 'pc-b', name: 'Second', fingerprint: 'b'.repeat(64) }
const moved = { ...device, site: 's2' }
const replaced = { ...moved, generation: 2, fingerprint: 'c'.repeat(64) }

function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), 'rete-binding-reconcile-'))
  const path = join(directory, 'registry.sqlite')
  let db
  t.after(() => {
    db?.close()
    rmSync(directory, { recursive: true, force: true })
  })
  const start = (devices, developmentEnrollmentCodes = false) => {
    createRegistry({
      db: path, devices, developmentEnrollmentCodes,
      organization: { id: 'org', label: 'Fleet' },
      sites: [{ id: 's1', label: 'Seoul' }, { id: 's2', label: 'Busan' }],
      members: [{ id: 'admin', issuer: 'synthetic', subject: 'admin', role: 'admin', sites: [] }],
    }).close()
  }
  start([device, retiring])
  db = new DatabaseSync(path)
  const rows = table => db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all()
  const snapshot = () => ['installation', 'used_certificate', 'assignment', 'enrollment_event'].map(rows)
  return { start, db, rows, snapshot }
}

for (const [label, event, action] of [
  ['ignored retirement', 'BEFORE UPDATE OF active ON installation WHEN NEW.active = 0',
    'SELECT RAISE(IGNORE)'],
  ['ignored replacement', 'BEFORE UPDATE OF generation ON installation WHEN NEW.generation > OLD.generation',
    'SELECT RAISE(IGNORE)'],
  ['assignment site tampering', "AFTER UPDATE OF site ON assignment WHEN NEW.site = 's2'",
    'UPDATE assignment SET site = OLD.site WHERE id = NEW.id'],
  ['orphan assignment', 'AFTER UPDATE OF site ON assignment',
    "INSERT INTO assignment (id, site, generation, binding) VALUES ('orphan', NEW.site, NEW.generation, 'orphan')"],
]) {
  test(`binding reconciliation rolls back after ${label}`, t => {
    const { start, db, snapshot } = fixture(t)
    const before = snapshot()
    db.exec(`CREATE TRIGGER inject_fault ${event} BEGIN ${action}; END`)
    assert.throws(() => start([replaced]), unavailable)
    assert.deepEqual(snapshot(), before)
    db.exec('DROP TRIGGER inject_fault')
    start([replaced])
  })
}

test('binding reconciliation preserves a move, replacement and retirement across restarts', t => {
  const { start, rows, snapshot } = fixture(t)
  start([moved, retiring])
  assert.deepEqual(rows('assignment').map(({ id, site, generation }) => [id, site, generation]), [
    [device.id, 's2', 1], [retiring.id, 's1', 1],
  ])

  start([replaced])
  assert.deepEqual(rows('installation').map(({ id, generation, fingerprint, active }) =>
    [id, generation, fingerprint, active]), [
    [device.id, 2, replaced.fingerprint, 1], [retiring.id, 1, retiring.fingerprint, 0],
  ])
  assert.deepEqual(rows('assignment').map(({ id, site, generation }) => [id, site, generation]), [
    [device.id, 's2', 2],
  ])
  assert.deepEqual(rows('used_certificate').map(({ fingerprint }) => fingerprint).sort(),
    [device.fingerprint, retiring.fingerprint, replaced.fingerprint])
  const after = snapshot()
  start([replaced])
  assert.deepEqual(snapshot(), after)
})

test('enrollment code initialization rolls back deleted certificate history and its config change', t => {
  const { start, db, rows } = fixture(t)
  const config = rows('enrollment_code_config')
  const certificates = rows('used_certificate')
  db.exec(`
    CREATE TRIGGER lose_history AFTER INSERT ON enrollment_code_config
    BEGIN DELETE FROM used_certificate; END;
  `)
  assert.throws(() => start([moved, retiring], true), unavailable)
  assert.deepEqual(rows('used_certificate'), certificates)
  assert.deepEqual(rows('enrollment_code_config'), config)
  assert.equal(rows('assignment').find(({ id }) => id === device.id).site, moved.site)
  db.exec('DROP TRIGGER lose_history')
  start([moved, retiring], true)
  assert.notDeepEqual(rows('enrollment_code_config'), config)
})
