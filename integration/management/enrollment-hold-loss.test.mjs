import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { createRegistry } from './registry.mjs'

const version = JSON.parse(readFileSync(new URL('../../client/package.json', import.meta.url))).version
const admin = { id: 'admin', role: 'admin', label: 'Admin', issuer: 'issuer', subject: 'a', sites: [] }
const alternate = { ...admin, subject: 'b' }
const asset = { id: 'plan-a', name: 'Planned', site: 's1' }
const candidate = { id: asset.id, spkiSha256: 'f'.repeat(64) }
const device = (id, cert, generation = 1) => ({
  id, name: id, site: 's1', fingerprint: cert.repeat(64), generation,
})
const retained = device('pc1', 'a')
const retiring = device('pc2', 'b')
const retired = device('pc3', 'c')
const conflict = { status: 409 }

function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), 'rete-enrollment-hold-loss-'))
  const path = join(directory, 'registry.sqlite')
  const db = new DatabaseSync(path)
  const registries = []
  t.after(() => {
    for (const registry of registries.reverse()) registry.close()
    db.close()
    rmSync(directory, { recursive: true, force: true })
  })
  function open(devices = [retained], member = admin) {
    const registry = createRegistry({
      db: path, devices, members: [member],
      organization: { id: 'org', label: 'Organization' },
      sites: [{ id: 's1', label: 'Seoul' }, { id: 's2', label: 'Busan' }],
      plannedAssets: [asset], enrollmentCandidates: [candidate],
    })
    registries.push(registry)
    assert.equal(typeof registry.enrollmentHold, 'function')
    return registry
  }
  return { db, open }
}

function seedLegacy(db) {
  db.exec(`
    CREATE TABLE organization (
      singleton INTEGER PRIMARY KEY CHECK (singleton = 1), id TEXT NOT NULL
    ) STRICT;
    CREATE TABLE installation (
      id TEXT PRIMARY KEY, generation INTEGER NOT NULL, fingerprint TEXT NOT NULL UNIQUE,
      active INTEGER NOT NULL CHECK (active IN (0, 1)), sequence INTEGER NOT NULL DEFAULT 0,
      os TEXT, version TEXT, received_at TEXT
    ) STRICT;
    CREATE TABLE used_certificate (fingerprint TEXT PRIMARY KEY) STRICT;
    CREATE TABLE site_review_outage (
      site TEXT PRIMARY KEY, active INTEGER NOT NULL CHECK (active IN (0, 1)),
      last_confirmed_at TEXT, generation TEXT NOT NULL
    ) STRICT;
    INSERT INTO organization VALUES (1, 'org');
  `)
  db.prepare('INSERT INTO used_certificate VALUES (?)').run(retained.fingerprint)
  db.prepare('INSERT INTO installation VALUES (?, ?, ?, 1, 7, ?, ?, ?)')
    .run(retained.id, retained.generation, retained.fingerprint, 'linux', version, '2026-01-01T00:00:00.000Z')
}

function rows(db, table, order) {
  return db.prepare(`SELECT * FROM ${table} ORDER BY ${order}`).all()
}

function bindings(db) {
  return {
    installations: rows(db, 'installation', 'id'),
    certificates: rows(db, 'used_certificate', 'fingerprint'),
    assignments: rows(db, 'assignment', 'id'),
    events: rows(db, 'enrollment_event', 'sequence'),
  }
}

function change(registry, action, revision = registry.enrollmentHold(admin).revision) {
  return registry.changeEnrollmentHold(admin, { action, revision })
}

function approve(registry, { revision, spkiSha256 }) {
  return registry.enrollmentReview(admin, asset.id, { action: 'approve', revision, spkiSha256 })
}

function report(registry, sequence) {
  assert.deepEqual(registry.report(retained.fingerprint, {
    id: retained.id, generation: retained.generation, sequence, os: 'linux', version,
  }), { accepted: true })
}

test('legacy installation upgrades to enrollment sequence zero without losing reports', t => {
  const { db, open } = fixture(t)
  seedLegacy(db)
  const registry = open()
  const state = registry.enrollmentHold(admin)
  assert.deepEqual([state.paused, state.sequence, state.changedAt], [false, 0, null])
  assert.equal(rows(db, 'installation', 'id')[0].sequence, 7)
  const reopened = open()
  assert.deepEqual(reopened.enrollmentHold(admin), { ...state, scopeRevision: reopened.me(admin).scopeRevision })
  report(registry, 8)
})

test('failed legacy reconciliation rolls back schema and binding writes before a retry', t => {
  const { db, open } = fixture(t)
  seedLegacy(db)
  db.exec(`CREATE TRIGGER reject_review_reconcile BEFORE INSERT ON site_review_outage
    BEGIN SELECT RAISE(ABORT, 'forced review failure'); END;`)
  const before = {
    schema: rows(db, 'sqlite_schema', 'name'),
    installations: rows(db, 'installation', 'id'),
    certificates: rows(db, 'used_certificate', 'fingerprint'),
  }
  assert.throws(() => open([retained, retiring]), /forced review failure/)
  assert.deepEqual(rows(db, 'sqlite_schema', 'name'), before.schema)
  assert.deepEqual(rows(db, 'installation', 'id'), before.installations)
  assert.deepEqual(rows(db, 'used_certificate', 'fingerprint'), before.certificates)

  db.exec('DROP TRIGGER reject_review_reconcile')
  assert.equal(open([retained, retiring]).enrollmentHold(admin).sequence, 0)
  assert.deepEqual(rows(db, 'installation', 'id').map(row => row.id), [retained.id, retiring.id])
})

test('paused startup rejects forbidden bindings atomically and permits safe retirement and reports', t => {
  const { db, open } = fixture(t)
  open([retained, retiring, retired])
  const original = open([retained, retiring])
  report(original, 1)
  const paused = change(original, 'pause')
  assert.deepEqual([paused.paused, paused.sequence], [true, 1])
  const before = bindings(db)

  for (const [kind, devices] of [
    ['new', [retained, device('pc4', 'd')]],
    ['reactivated', [retained, device(retired.id, 'e', 2)]],
    ['replacement', [device(retained.id, 'd', 2)]],
    ['site move', [{ ...retained, site: 's2' }]],
  ]) {
    assert.throws(() => open(devices), conflict, kind)
    assert.deepEqual(bindings(db), before, kind)
    assert.deepEqual(original.enrollmentHold(admin), paused, kind)
  }

  const same = open([retained, retiring])
  assert.deepEqual(same.enrollmentHold(admin), { ...paused, scopeRevision: same.me(admin).scopeRevision })
  assert.deepEqual(bindings(db), before)
  report(original, 2)
  const safe = open([retained])
  assert.equal(safe.enrollmentHold(admin).paused, true)
  assert.throws(() => safe.detail(admin, retiring.id), { status: 404, code: 'not-found' })
  assert.equal(rows(db, 'installation', 'id').find(row => row.id === retiring.id).active, 0)
  assert.equal(rows(db, 'enrollment_event', 'sequence').at(-1).kind, 'retired')
  report(safe, 3)
})

test('A to B to A administrator changes fence old hold and approval writers', t => {
  const { db, open } = fixture(t)
  const first = open()
  const initialHold = first.enrollmentHold(admin)
  const initialReview = first.enrollmentReview(admin, asset.id)
  const middle = open([retained], alternate)
  const current = open()
  const hold = current.enrollmentHold(admin)
  const review = current.enrollmentReview(admin, asset.id)
  const audit = rows(db, 'enrollment_review_audit', 'ordinal')
  for (const [stale, member] of [[first, admin], [middle, alternate]]) {
    assert.throws(() => stale.changeEnrollmentHold(member, { action: 'pause', revision: hold.revision }))
    assert.throws(() => stale.enrollmentReview(member, asset.id, {
      action: 'approve', revision: review.revision, spkiSha256: review.spkiSha256,
    }))
  }
  assert.throws(() => change(current, 'pause', initialHold.revision), conflict)
  assert.deepEqual(current.enrollmentHold(admin), hold)
  assert.deepEqual(current.enrollmentReview(admin, asset.id), review)
  assert.deepEqual(rows(db, 'enrollment_review_audit', 'ordinal'), audit)
  assert.equal(initialReview.state, 'pending')
  assert.equal(approve(current, review).state, 'approved')
  assert.equal(change(current, 'pause').paused, true)
})

test('failed invalidation audit rolls back the hold and preserves the approval', t => {
  const { db, open } = fixture(t)
  const registry = open()
  const approved = approve(registry, registry.enrollmentReview(admin, asset.id))
  const hold = registry.enrollmentHold(admin)
  assert.equal(hold.approved, 1)
  const audit = rows(db, 'enrollment_review_audit', 'ordinal')
  db.exec(`CREATE TRIGGER reject_invalidation BEFORE INSERT ON enrollment_review_audit
    WHEN NEW.action = 'invalidate'
    BEGIN SELECT RAISE(ABORT, 'forced invalidation audit failure'); END;`)
  assert.throws(() => change(registry, 'pause', hold.revision), { status: 503 })
  assert.deepEqual(registry.enrollmentHold(admin), hold)
  assert.deepEqual(registry.enrollmentReview(admin, asset.id), approved)
  assert.deepEqual(rows(db, 'enrollment_review_audit', 'ordinal'), audit)
  db.exec('DROP TRIGGER reject_invalidation')
  assert.equal(change(registry, 'pause', hold.revision).approved, 0)
})
