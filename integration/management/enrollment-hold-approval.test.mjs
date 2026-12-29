import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { createRegistry } from './registry.mjs'
import { admin, iso, pc, unavailable } from './tests/trust-rollout-fixture.mjs'

const blocked = { code: 'ERR_SQLITE_ERROR', errcode: 1811 }
const ids = ['planned', 'other']
function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), 'rete-hold-approval-'))
  const path = join(directory, 'registry.sqlite')
  const db = new DatabaseSync(path)
  const handles = []
  t.after(() => {
    for (const registry of handles.reverse()) registry.close()
    db.close()
    rmSync(directory, { recursive: true, force: true })
  })
  function open() {
    const registry = createRegistry({
      db: path, devices: [pc], members: [admin],
      organization: { id: 'org', label: 'Fleet' },
      sites: [{ id: 's1', label: 'Seoul' }],
      plannedAssets: ids.map(id => ({ id, name: id, site: 's1' })),
      enrollmentCandidates: ids.map((id, i) => ({ id, spkiSha256: String(i + 1).repeat(64) })),
    })
    handles.push(registry)
    return registry
  }
  const rows = table => db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all()
  const snapshot = () => ['enrollment_review', 'enrollment_review_audit', 'enrollment_hold_approval',
    'enrollment_hold_state', 'enrollment_hold_audit'].map(rows)
  return { db, open, rows, snapshot }
}

function cycle(registry) {
  for (const action of ['pause', 'resume']) {
    const { revision } = registry.enrollmentHold(admin)
    registry.changeEnrollmentHold(admin, { action, revision })
  }
}

function request(registry, action = 'approve') {
  const { revision, spkiSha256 } = registry.enrollmentReview(admin, ids[0])
  return { action, revision, spkiSha256 }
}

test('a prepared legacy approval cannot reuse a pending revision after any resume', t => {
  const { db, open, rows, snapshot } = fixture(t)
  const registry = open()
  const stale = request(registry)
  const update = db.prepare('UPDATE enrollment_review SET approved_by = ?, approved_at = ? WHERE id = ?')
  const audit = db.prepare(`INSERT INTO enrollment_review_audit
    (organization_id, id, site_id, spki_sha256, action, actor, recorded_at)
    VALUES ('org', ?, 's1', ?, 'approve', ?, ?)`)
  const pendingRevision = () => {
    const { binding } = db.prepare('SELECT binding FROM enrollment_review WHERE id = ?').get(ids[0])
    return createHash('sha256').update(JSON.stringify([binding, 'pending'])).digest('hex')
  }
  assert.equal(pendingRevision(), stale.revision)
  assert.equal(update.run(admin.id, iso(), ids[1]).changes, 1)
  assert.equal(audit.run(ids[1], '2'.repeat(64), admin.id, iso()).changes, 1)

  for (const writer of [registry, open()]) {
    cycle(writer)
    const before = snapshot()
    assert.equal(pendingRevision(), stale.revision)
    assert.throws(() => registry.enrollmentReview(admin, ids[0], stale), { status: 409 })
    assert.throws(() => update.run(admin.id, iso(), ids[0]), blocked)
    assert.throws(() => audit.run(ids[0], stale.spkiSha256, admin.id, iso()), blocked)
    assert.throws(() => db.exec(`INSERT OR REPLACE INTO enrollment_review
      SELECT id, site_id, name, spki_sha256, binding, 'admin', 'now' FROM enrollment_review`), blocked)
    assert.throws(() => db.exec("UPDATE enrollment_review_audit SET action = 'approve'"), blocked)
    assert.deepEqual(snapshot(), before)
    assert.equal(registry.enrollmentReview(admin, ids[0], request(writer)).state, 'approved')
    assert.deepEqual(rows('enrollment_hold_approval'), [])
    assert.throws(() => update.run(admin.id, iso(), ids[1]), blocked)
  }
  assert.equal(open().enrollmentReview(admin, ids[0], request(registry, 'revoke')).state, 'revoked')
  assert.deepEqual(rows('enrollment_hold_approval'), [])
})

for (const [label, fault] of [
  ['second candidate', `AFTER UPDATE ON enrollment_review WHEN NEW.id = 'planned'
    BEGIN UPDATE enrollment_review SET approved_by = NEW.approved_by, approved_at = NEW.approved_at
      WHERE id = 'other'; END`],
  ['early audit', `AFTER UPDATE ON enrollment_review BEGIN
    INSERT INTO enrollment_review_audit (organization_id, id, site_id, spki_sha256, action, actor, recorded_at)
    VALUES ('org', NEW.id, NEW.site_id, NEW.spki_sha256, 'approve', NEW.approved_by, NEW.approved_at); END`],
  ['ignored audit', 'BEFORE INSERT ON enrollment_review_audit BEGIN SELECT RAISE(IGNORE); END'],
  ['ignored cleanup', 'BEFORE DELETE ON enrollment_hold_approval BEGIN SELECT RAISE(IGNORE); END'],
]) {
  test(`approval permit rolls back with the review and audit on ${label}`, t => {
    const { db, open, rows, snapshot } = fixture(t)
    const registry = open()
    cycle(registry)
    const fresh = request(registry)
    const before = snapshot()
    db.exec(`CREATE TRIGGER approval_fault ${fault}`)
    assert.throws(() => registry.enrollmentReview(admin, ids[0], fresh))
    assert.deepEqual(snapshot(), before)
    db.exec('DROP TRIGGER approval_fault')
    assert.equal(registry.enrollmentReview(admin, ids[0], fresh).state, 'approved')
    assert.deepEqual(rows('enrollment_hold_approval'), [])
    assert.equal(rows('enrollment_review_audit').length, 1)
  })
}

test('existing hold schema upgrades on restart and partial guard loss fails closed', t => {
  const { db, open, rows } = fixture(t)
  const registry = open()
  cycle(registry)
  const history = rows('enrollment_hold_audit')
  const triggers = db.prepare(`SELECT name FROM sqlite_schema
    WHERE type = 'trigger' AND name GLOB 'enrollment_hold_approval_*'`).all()
  assert.equal(triggers.length, 4)
  for (const { name } of triggers) db.exec(`DROP TRIGGER ${name}`)
  db.exec('DROP TABLE enrollment_hold_approval')
  const upgraded = open()
  assert.deepEqual(rows('enrollment_hold_audit'), history)
  assert.throws(() => db.exec("UPDATE enrollment_review SET approved_by = 'admin'"), blocked)
  const fresh = request(upgraded)
  db.exec(`DROP TRIGGER ${triggers[0].name}`)
  assert.throws(() => upgraded.enrollmentReview(admin, ids[0], fresh), unavailable)
  assert.throws(() => open(), unavailable)
  assert.deepEqual(rows('enrollment_hold_approval'), [])
})

test('a leftover permit blocks current approval and startup without erasing evidence', t => {
  const { db, open, snapshot } = fixture(t)
  const registry = open()
  cycle(registry)
  const fresh = request(registry)
  db.exec(`INSERT INTO enrollment_hold_approval
    SELECT 1, 0, s.sequence, s.authority, s.organization_id, r.id, r.binding, r.site_id,
      r.spki_sha256, 'admin', '2026-01-01T00:00:00.000Z'
    FROM enrollment_hold_state AS s CROSS JOIN enrollment_review AS r WHERE r.id = 'planned'`)
  const before = snapshot()
  assert.throws(() => registry.enrollmentReview(admin, ids[0], fresh), unavailable)
  assert.throws(() => open(), unavailable)
  assert.deepEqual(snapshot(), before)
})
