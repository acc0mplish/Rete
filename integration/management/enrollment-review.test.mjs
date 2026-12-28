import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { createRegistry } from './registry.mjs'
import { validEnrollmentCandidates } from './registry/enrollment-review.mjs'

const admin = { id: '관리자 1', role: 'admin', label: 'Admin', issuer: 'issuer', subject: 'a', sites: ['s1'] }
const viewer = { ...admin, id: 'viewer', role: 'viewer', subject: 'v' }
const organizationId = '테스트 조직'
const asset = { id: 'plan-a', site: '서울 2', name: 'Desk' }
const candidate = { id: asset.id, spkiSha256: 'a'.repeat(64) }
const stale = { status: 409, code: 'stale-enrollment-review' }
const missing = { status: 404, code: 'not-found' }
const unavailable = { status: 503, code: 'unavailable' }

function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), 'rete-enrollment-review-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  const config = {
    db: join(directory, 'fleet.sqlite'),
    organization: { id: organizationId, label: 'Organization' },
    sites: [{ id: 's1', label: 'First' }, { id: asset.site, label: 'Second' }],
    members: [admin, viewer],
    devices: [],
    plannedAssets: [asset],
    enrollmentCandidates: [candidate],
  }
  function open(overrides) {
    const registry = createRegistry({ ...config, ...overrides })
    t.after(() => registry.close())
    return registry
  }
  const db = new DatabaseSync(config.db)
  t.after(() => db.close())
  return { open, db }
}

function command(registry, review, action = 'approve', overrides) {
  const { revision, spkiSha256 } = review
  return registry.enrollmentReview(admin, review.id, { action, revision, spkiSha256, ...overrides })
}

test('candidate validation, administrator scope and exact command contract', t => {
  const { open, db } = fixture(t)
  assert.equal(validEnrollmentCandidates(undefined), true)
  assert.equal(validEnrollmentCandidates([]), true)
  for (const invalid of [
    null, [null], [{ ...candidate, extra: true }], [{ ...candidate, id: 'missing' }],
    [{ ...candidate, spkiSha256: candidate.spkiSha256.toUpperCase() }],
    [{ ...candidate, spkiSha256: candidate.spkiSha256 + '\n' }],
    [candidate, { ...candidate, spkiSha256: 'b'.repeat(64) }],
    [candidate, { ...candidate, id: 'plan-b' }],
  ]) {
    assert.throws(() => open({
      plannedAssets: [asset, { ...asset, id: 'plan-b' }], enrollmentCandidates: invalid,
    }), { status: 400, code: 'invalid-enrollment-candidates' })
  }
  const disabled = open({ enrollmentCandidates: [] })
  assert.equal(disabled.me(admin).enrollmentReviewSupported, undefined)
  assert.throws(() => disabled.enrollmentReview(admin, asset.id), missing)
  const registry = open()
  assert.equal(registry.me(admin).enrollmentReviewSupported, true)
  assert.equal(registry.me(viewer).enrollmentReviewSupported, undefined)
  assert.throws(() => registry.enrollmentReview(viewer, asset.id), { status: 403, code: 'forbidden' })
  assert.throws(() => registry.enrollmentReview(admin, 'missing'), missing)
  const pending = registry.enrollmentReview(admin, asset.id)
  assert.match(pending.revision, /^[0-9a-f]{64}$/)
  assert.deepEqual(pending, {
    ...candidate, organizationId, siteId: asset.site, revision: pending.revision,
    state: 'pending', actor: null, changedAt: null,
  })
  assert.throws(() => command(registry, pending, 'revoke'), stale)
  assert.throws(() => command(registry, pending, 'approve', { spkiSha256: 'b'.repeat(64) }), stale)
  assert.throws(() => command(registry, pending, 'approve', { extra: true }),
    { status: 400, code: 'invalid-enrollment-review' })

  const second = open()
  assert.deepEqual(second.enrollmentReview(admin, asset.id), pending)
  const approved = command(registry, pending)
  assert.equal(approved.state, 'approved')
  assert.equal(approved.actor, admin.id)
  assert.equal(new Date(approved.changedAt).toISOString(), approved.changedAt)
  assert.throws(() => command(second, pending), stale)
  assert.throws(() => command(second, approved), stale)
  assert.deepEqual(open().enrollmentReview(admin, asset.id), approved)
  assert.equal(db.prepare('SELECT count(*) AS n FROM installation').get().n, 0)
})

test('replacement and restoration invalidate old approvals and fence old connections', t => {
  const { open, db } = fixture(t)
  let current = open()
  for (const replacement of [
    { plannedAssets: [{ ...asset, name: 'Renamed' }] },
    { plannedAssets: [{ ...asset, site: 's1' }] },
    { enrollmentCandidates: [{ ...candidate, spkiSha256: 'b'.repeat(64) }] },
    { enrollmentCandidates: [] },
  ]) {
    const prior = command(current, current.enrollmentReview(admin, asset.id))
    open(replacement)
    assert.throws(() => current.enrollmentReview(admin, asset.id), stale)
    const restored = open()
    const pending = restored.enrollmentReview(admin, asset.id)
    assert.equal(pending.state, 'pending')
    assert.notEqual(pending.revision, prior.revision)
    assert.throws(() => current.enrollmentReview(admin, asset.id), stale)
    assert.throws(() => command(current, pending), stale)
    assert.throws(() => command(restored, prior), stale)
    current = restored
  }
  assert.equal(db.prepare("SELECT count(*) AS n FROM enrollment_review_audit WHERE action = 'invalidate'").get().n, 4)
})

test('revocation remains permanent across removal, registration, retirement and reassignment', t => {
  const { open } = fixture(t)
  const registry = open()
  const approved = command(registry, registry.enrollmentReview(admin, asset.id))
  const revoked = command(registry, approved, 'revoke')
  assert.equal(revoked.state, 'revoked')
  assert.equal(revoked.actor, admin.id)
  assert.equal(new Date(revoked.changedAt).toISOString(), revoked.changedAt)
  assert.throws(() => command(registry, revoked), stale)
  const registered = {
    devices: [{ ...asset, generation: 1, fingerprint: 'c'.repeat(64) }],
    plannedAssets: [], enrollmentCandidates: [],
  }
  assert.throws(() => open(registered).enrollmentReview(admin, asset.id), missing)
  open({ ...registered, devices: [] })
  assert.throws(() => open(), { status: 400, code: 'invalid-planned-assets' })
  const next = { ...asset, id: 'plan-b' }
  const moved = open({ plannedAssets: [next], enrollmentCandidates: [{ ...candidate, id: next.id }] })
  const retained = moved.enrollmentReview(admin, next.id)
  assert.deepEqual(retained, { ...revoked, id: next.id, revision: retained.revision })
  assert.throws(() => command(moved, retained), stale)
})

test('audit failure rolls back commands and registration reconciliation', t => {
  const { open, db } = fixture(t)
  const registry = open()
  const pending = registry.enrollmentReview(admin, asset.id)
  db.exec(`CREATE TRIGGER refuse_audit BEFORE INSERT ON enrollment_review_audit
    BEGIN SELECT RAISE(ABORT, 'audit unavailable'); END`)
  assert.throws(() => command(registry, pending), /audit unavailable/)
  assert.deepEqual(registry.enrollmentReview(admin, asset.id), pending)
  db.exec('DROP TRIGGER refuse_audit')
  const approved = command(registry, pending)
  db.exec(`CREATE TRIGGER refuse_audit BEFORE INSERT ON enrollment_review_audit
    BEGIN SELECT RAISE(ABORT, 'audit unavailable'); END`)
  assert.throws(() => command(registry, approved, 'revoke'), /audit unavailable/)
  const registered = {
    devices: [{ ...asset, generation: 1, fingerprint: 'c'.repeat(64) }],
    plannedAssets: [], enrollmentCandidates: [],
  }
  assert.throws(() => open(registered), /audit unavailable/)
  assert.deepEqual(registry.enrollmentReview(admin, asset.id), approved)
  assert.equal(db.prepare('SELECT count(*) AS n FROM installation').get().n, 0)
  db.exec('DROP TRIGGER refuse_audit')
  open(registered)
  assert.throws(() => registry.enrollmentReview(admin, asset.id), stale)
  assert.deepEqual({ ...db.prepare("SELECT id, actor, site_id FROM enrollment_review_audit WHERE action = 'invalidate'").get() },
    { id: asset.id, actor: 'system', site_id: asset.site })
})

const commandFaults = [
  ['ignored audit insert', `BEFORE INSERT ON enrollment_review_audit
    BEGIN SELECT RAISE(IGNORE); END`],
  ['deleted audit row', `AFTER INSERT ON enrollment_review_audit
    BEGIN DELETE FROM enrollment_review_audit WHERE ordinal = NEW.ordinal; END`],
  ['altered audit row', `AFTER INSERT ON enrollment_review_audit
    BEGIN UPDATE enrollment_review_audit SET actor = 'changed' WHERE ordinal = NEW.ordinal; END`],
  ['extra audit write', `AFTER INSERT ON enrollment_review_audit
    BEGIN
      INSERT INTO enrollment_review_audit
        (organization_id, id, site_id, spki_sha256, action, actor, recorded_at)
      SELECT NEW.organization_id, NEW.id, NEW.site_id, NEW.spki_sha256, 'invalidate', NEW.actor, NEW.recorded_at
      WHERE NEW.action <> 'invalidate';
    END`],
  ['ignored review update', `BEFORE UPDATE ON enrollment_review
    BEGIN SELECT RAISE(IGNORE); END`],
  ['altered review row', `AFTER INSERT ON enrollment_review_audit
    BEGIN UPDATE enrollment_review SET name = 'changed' WHERE id = NEW.id; END`],
]

for (const action of ['approve', 'revoke']) {
  const faults = action === 'approve' ? [...commandFaults, [
    'revocation inserted during approval update', `AFTER UPDATE ON enrollment_review
      BEGIN
        INSERT INTO enrollment_review_audit
          (organization_id, id, site_id, spki_sha256, action, actor, recorded_at)
        VALUES ('${organizationId}', NEW.id, NEW.site_id, NEW.spki_sha256, 'revoke', NEW.approved_by, NEW.approved_at);
      END`,
  ]] : commandFaults

  for (const [fault, trigger] of faults) {
    test(`${action} rolls back and can retry after ${fault}`, t => {
      const { open, db } = fixture(t)
      const registry = open()
      const pending = registry.enrollmentReview(admin, asset.id)
      const before = action === 'approve' ? pending : command(registry, pending)
      const review = db.prepare('SELECT * FROM enrollment_review WHERE id = ?')
      const audit = db.prepare('SELECT * FROM enrollment_review_audit ORDER BY ordinal')
      const reviewBefore = review.get(asset.id)
      const auditBefore = audit.all()

      db.exec(`CREATE TRIGGER command_fault ${trigger}`)
      assert.throws(() => command(registry, before, action), unavailable)
      assert.deepEqual(review.get(asset.id), reviewBefore)
      assert.deepEqual(audit.all(), auditBefore)
      assert.deepEqual(registry.enrollmentReview(admin, asset.id), before)

      db.exec('DROP TRIGGER command_fault')
      const after = command(registry, before, action)
      assert.equal(after.state, action === 'approve' ? 'approved' : 'revoked')
      assert.deepEqual(registry.enrollmentReview(admin, asset.id), after)
      const auditAfter = audit.all()
      assert.deepEqual(auditAfter.slice(0, -1), auditBefore)
      const { ordinal, ...entry } = auditAfter.at(-1)
      assert.deepEqual(entry, {
        organization_id: before.organizationId, id: asset.id, site_id: asset.site,
        spki_sha256: candidate.spkiSha256, action, actor: admin.id, recorded_at: after.changedAt,
      })
    })
  }
}
