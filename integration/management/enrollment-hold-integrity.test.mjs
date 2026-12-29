import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { createRegistry } from './registry.mjs'

const admin = { id: 'admin', role: 'admin', label: 'Admin', issuer: 'issuer', subject: 'a', sites: [] }
const ids = ['approved-a', 'approved-b']
const unavailable = { status: 503, code: 'unavailable' }

function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), 'rete-enrollment-hold-integrity-'))
  const path = join(directory, 'fleet.sqlite')
  const registries = []
  const db = new DatabaseSync(path)
  t.after(() => {
    for (const registry of registries.reverse()) registry.close()
    db.close()
    rmSync(directory, { recursive: true, force: true })
  })
  function open() {
    const registry = createRegistry({
      db: path,
      organization: { id: 'org', label: 'Organization' },
      sites: [{ id: 's1', label: 'Seoul' }],
      members: [admin],
      devices: [],
      plannedAssets: ids.map(id => ({ id, site: 's1', name: id })),
      enrollmentCandidates: ids.map((id, index) => ({
        id, spkiSha256: (index + 1).toString(16).repeat(64),
      })),
    })
    registries.push(registry)
    return registry
  }
  return { db, open }
}

function approve(registry, id) {
  const { revision, spkiSha256 } = registry.enrollmentReview(admin, id)
  const review = registry.enrollmentReview(admin, id, { action: 'approve', revision, spkiSha256 })
  assert.equal(review.state, 'approved')
  return review
}

const faults = [
  ['ignored invalidation audit insert', `BEFORE INSERT ON enrollment_review_audit
    WHEN NEW.action = 'invalidate'
    BEGIN SELECT RAISE(IGNORE); END`],
  ['mutated prior approval audit row', `AFTER INSERT ON enrollment_review_audit
    WHEN NEW.action = 'invalidate'
    BEGIN
      UPDATE enrollment_review_audit SET actor = 'changed'
      WHERE id = 'approved-a' AND action = 'approve';
    END`],
]

for (const [fault, trigger] of faults) {
  test(`pause rolls back after ${fault} and retries cleanly`, t => {
    const { db, open } = fixture(t)
    const registry = open()
    assert.equal(typeof registry.enrollmentHold, 'function')
    const observer = open()
    const approvals = ids.map(id => approve(registry, id))
    const proof = registry.enrollmentProof(admin, ids[0], { action: 'challenge', revision: approvals[0].revision })
    assert.equal(proof.state, 'pending')
    const reviewRows = db.prepare('SELECT * FROM enrollment_review ORDER BY id')
    const auditRows = db.prepare('SELECT * FROM enrollment_review_audit ORDER BY ordinal')
    const proofRows = db.prepare('SELECT * FROM enrollment_proof ORDER BY id')
    const snapshot = () => ({ reviews: reviewRows.all(), audit: auditRows.all(), proofs: proofRows.all() })
    const before = snapshot()
    const initial = registry.enrollmentHold(admin)
    assert.equal(initial.paused, false)
    assert.equal(initial.sequence, 0)
    assert.equal(initial.approved, 2)
    const observerInitial = { ...initial, scopeRevision: observer.me(admin).scopeRevision }
    assert.deepEqual(observer.enrollmentHold(admin), observerInitial)

    db.exec(`CREATE TRIGGER hold_fault ${trigger}`)
    assert.throws(
      () => registry.changeEnrollmentHold(admin, { action: 'pause', revision: initial.revision }),
      unavailable,
    )
    assert.deepEqual(snapshot(), before)
    assert.deepEqual(ids.map(id => registry.enrollmentReview(admin, id)), approvals)
    assert.deepEqual(registry.enrollmentHold(admin), initial)
    assert.deepEqual(observer.enrollmentHold(admin), observerInitial)

    db.exec('DROP TRIGGER hold_fault')
    const paused = registry.changeEnrollmentHold(admin, { action: 'pause', revision: initial.revision })
    assert.equal(paused.paused, true)
    assert.equal(paused.sequence, 1)
    assert.equal(paused.approved, 0)
    assert.equal(paused.proofs, 0)
    assert.notEqual(paused.revision, initial.revision)
    assert.deepEqual(registry.enrollmentHold(admin), paused)
    assert.deepEqual(observer.enrollmentHold(admin), {
      ...paused, scopeRevision: observer.me(admin).scopeRevision,
    })
    for (const id of ids) assert.equal(registry.enrollmentReview(admin, id).state, 'pending')
    const after = auditRows.all()
    assert.deepEqual(after.slice(0, before.audit.length), before.audit)
    assert.deepEqual(
      after.slice(before.audit.length).map(({ id, action }) => [id, action]).sort(),
      ids.map(id => [id, 'invalidate']),
    )
  })
}
