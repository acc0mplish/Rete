import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { createRegistry } from './registry.mjs'

const organization = { id: 'org', label: 'Organization' }
const admin = { id: 'admin', role: 'admin', label: 'Admin', issuer: 'issuer', subject: 'admin', sites: ['s1', 's2'] }
const target = { id: 'plan-a', site: 's1', name: 'Desk' }
const other = { id: 'plan-b', site: 's1', name: 'Other' }
const candidates = [
  { id: target.id, spkiSha256: 'a'.repeat(64) },
  { id: other.id, spkiSha256: 'b'.repeat(64) },
]

const faults = [
  ['missing invalidation audit', { site: 's2' },
    "BEFORE INSERT ON enrollment_review_audit WHEN NEW.action = 'invalidate'",
    'SELECT RAISE(IGNORE)'],
  ['ignored deletion', { name: 'Renamed' },
    "BEFORE DELETE ON enrollment_review WHEN OLD.id = 'plan-a'",
    'SELECT RAISE(IGNORE)'],
  ['ignored replacement', { spkiSha256: 'c'.repeat(64) },
    "BEFORE INSERT ON enrollment_review WHEN NEW.id = 'plan-a'",
    'SELECT RAISE(IGNORE)'],
  ['mutated replacement', { site: 's2' },
    "AFTER INSERT ON enrollment_review WHEN NEW.id = 'plan-a'",
    "UPDATE enrollment_review SET name = 'Unexpected' WHERE id = NEW.id"],
  ['invalidation audit removed after deletion', { name: 'Renamed' },
    "AFTER DELETE ON enrollment_review WHEN OLD.id = 'plan-a'",
    "DELETE FROM enrollment_review_audit WHERE id = OLD.id AND action = 'invalidate'"],
  ['old proof restored during replacement', { spkiSha256: 'c'.repeat(64) },
    "AFTER INSERT ON enrollment_review WHEN NEW.id = 'plan-a'",
    'INSERT INTO enrollment_proof SELECT * FROM saved_target_proof'],
]

for (const [fault, replacement, event, statement] of faults) {
  test(`review reconciliation rolls back ${fault} and retries cleanly`, t => {
    const directory = mkdtempSync(join(tmpdir(), 'rete-review-reconcile-'))
    const config = {
      db: join(directory, 'fleet.sqlite'),
      organization,
      sites: [{ id: 's1', label: 'First' }, { id: 's2', label: 'Second' }],
      members: [admin],
      devices: [],
      plannedAssets: [target, other],
      enrollmentCandidates: candidates,
    }
    const db = new DatabaseSync(config.db)
    const registries = []
    t.after(() => {
      for (const registry of registries.reverse()) registry.close()
      db.close()
      rmSync(directory, { recursive: true, force: true })
    })
    function open(overrides) {
      const registry = createRegistry({ ...config, ...overrides })
      registries.push(registry)
      return registry
    }

    const original = open()
    const approvals = [target, other].map(({ id }) => {
      const { revision, spkiSha256 } = original.enrollmentReview(admin, id)
      const approval = original.enrollmentReview(admin, id, { action: 'approve', revision, spkiSha256 })
      const proof = original.enrollmentProof(admin, id, { action: 'challenge', revision: approval.revision })
      assert.equal(approval.state, 'approved')
      assert.equal(proof.state, 'pending')
      return approval
    })
    const rows = db.prepare('SELECT * FROM enrollment_review ORDER BY id')
    const audit = db.prepare('SELECT * FROM enrollment_review_audit ORDER BY ordinal')
    const proofs = db.prepare('SELECT * FROM enrollment_proof ORDER BY id')
    const before = { rows: rows.all(), audit: audit.all(), proofs: proofs.all() }

    const { site = target.site, name = target.name, spkiSha256 = candidates[0].spkiSha256 } = replacement
    const changed = {
      plannedAssets: [{ id: target.id, site, name }, other],
      enrollmentCandidates: [{ id: target.id, spkiSha256 }, candidates[1]],
    }
    db.exec(`
      CREATE TABLE saved_target_proof AS SELECT * FROM enrollment_proof WHERE id = 'plan-a';
      CREATE TRIGGER reconcile_fault ${event} BEGIN ${statement}; END;
    `)
    assert.throws(() => open(changed), { status: 503, code: 'unavailable' })
    assert.deepEqual({ rows: rows.all(), audit: audit.all(), proofs: proofs.all() }, before)
    assert.deepEqual(approvals.map(({ id }) => original.enrollmentReview(admin, id)), approvals)

    db.exec('DROP TRIGGER reconcile_fault')
    const pending = open(changed).enrollmentReview(admin, target.id)
    assert.notEqual(pending.revision, approvals[0].revision)
    assert.deepEqual(pending, {
      id: target.id, organizationId: organization.id, siteId: site, spkiSha256,
      revision: pending.revision, state: 'pending', actor: null, changedAt: null,
    })
    assert.throws(() => original.enrollmentReview(admin, target.id),
      { status: 409, code: 'stale-enrollment-review' })

    const restarted = open(changed)
    assert.deepEqual(restarted.enrollmentReview(admin, target.id), pending)
    assert.deepEqual(restarted.enrollmentReview(admin, other.id), approvals[1])
    assert.deepEqual(proofs.all(), before.proofs.filter(({ id }) => id === other.id))
    const after = audit.all()
    assert.equal(after.length, before.audit.length + 1)
    assert.deepEqual(after.slice(0, -1), before.audit)
    const { ordinal, recorded_at, ...invalidation } = after.at(-1)
    assert.ok(ordinal > before.audit.at(-1).ordinal)
    assert.equal(new Date(recorded_at).toISOString(), recorded_at)
    assert.deepEqual(invalidation, {
      organization_id: organization.id, id: target.id, site_id: target.site,
      spki_sha256: candidates[0].spkiSha256, action: 'invalidate', actor: 'system',
    })
  })
}
