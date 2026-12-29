import assert from 'node:assert/strict'
import { createHash, generateKeyPairSync, sign } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { createRegistry } from './registry.mjs'

const organization = { id: 'synthetic-org', label: 'Synthetic organization' }
const asset = { id: 'planned', site: 'synthetic-site', name: 'Planned device' }
const admin = { id: 'admin', label: 'Admin', role: 'admin', issuer: 'synthetic', subject: 'admin', sites: [] }
const other = { ...admin, id: 'other', subject: 'other' }
const conflict = { status: 409 }
const forbidden = { status: 403, code: 'forbidden' }

function fixture(t) {
  t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 0, 1) })
  const directory = mkdtempSync(join(tmpdir(), 'rete-enrollment-hold-code-'))
  const path = join(directory, 'fleet.sqlite')
  const db = new DatabaseSync(path)
  const registries = new Set()
  t.after(() => {
    for (const registry of registries) registry.close()
    db.close()
    rmSync(directory, { recursive: true, force: true })
  })

  const keys = generateKeyPairSync('ed25519')
  const spki = keys.publicKey.export({ format: 'der', type: 'spki' })
  const publicKey = spki.toString('base64url')
  const spkiSha256 = createHash('sha256').update(spki).digest('hex')
  const signature = message => sign(null, Buffer.from(JSON.stringify(message), 'utf8'), keys.privateKey)
    .toString('base64url')

  function open() {
    const registry = createRegistry({
      db: path, organization, members: [admin, other], devices: [],
      sites: [{ id: asset.site, label: 'Site' }], developmentEnrollmentCodes: true,
      plannedAssets: [asset], enrollmentCandidates: [{ id: asset.id, spkiSha256 }],
    })
    registries.add(registry)
    return registry
  }

  function close(registry) {
    registry.close()
    registries.delete(registry)
  }

  function signedProof({ id, organizationId, siteId, revision, nonce, expiresAt }) {
    return {
      action: 'verify', revision, nonce, publicKey,
      signature: signature(['rete-enrollment-proof-v1', organizationId, siteId, id, revision, nonce, expiresAt]),
    }
  }

  function signedCode({ id, organizationId, siteId, revision, code }) {
    return {
      id, organizationId, siteId, revision, code, publicKey,
      signature: signature(['rete-development-enrollment-code-v1', organizationId, siteId, id, revision, code]),
    }
  }

  return { db, open, close, spkiSha256, signedProof, signedCode }
}

function assertImpact({ approved, proofs, codes }, expected) {
  assert.deepEqual({ approved, proofs, codes }, expected)
}

test('enrollment hold cancels proofs and unused trial codes across connections and restart', t => {
  const { db, open, close, spkiSha256, signedProof, signedCode } = fixture(t)
  const registry = open()
  const peer = open()
  const review = connection => connection.enrollmentReview(admin, asset.id)
  const approve = (connection, revision) =>
    connection.enrollmentReview(admin, asset.id, { action: 'approve', revision, spkiSha256 })
  const approved = approve(registry, review(registry).revision)
  assert.equal(approved.state, 'approved')
  const challenge = (connection, member, revision = approved.revision) =>
    connection.enrollmentProof(member, asset.id, { action: 'challenge', revision })
  const verify = (connection, member, question) =>
    connection.enrollmentProof(member, asset.id, signedProof(question))

  function issue(member) {
    const question = challenge(registry, member)
    assert.equal(question.state, 'pending')
    assert.match(question.nonce, /^[a-f0-9]{64}$/)
    const verified = verify(registry, member, question)
    assert.equal(verified.state, 'verified')
    const body = { revision: verified.revision, verifiedAt: verified.verifiedAt }
    const receipt = registry.issueEnrollmentCode(member, asset.id, body)
    assert.match(receipt.code, /^[a-f0-9]{32}$/)
    return { body, check: signedCode(receipt) }
  }

  const used = issue(other)
  assert.deepEqual(registry.checkEnrollmentCode(used.check), { consumed: true })
  const unused = issue(admin)
  assert.equal(peer.enrollmentCodeStatus(admin, asset.id).state, 'pending')
  const originalQuestion = challenge(registry, other)
  assert.equal(originalQuestion.state, 'pending')

  assert.equal(typeof registry.changeEnrollmentHold,'function')
  const before = registry.enrollmentHold(admin)
  const activeImpact = { approved: 1, proofs: 2, codes: 1 }
  const emptyImpact = { approved: 0, proofs: 0, codes: 0 }
  assert.equal(before.paused, false)
  assert.equal(before.sequence, 0)
  assertImpact(before, activeImpact)

  t.mock.timers.tick(1)
  const replacement = challenge(peer, other)
  assert.equal(replacement.state, 'pending')
  assert.notEqual(replacement.nonce, originalQuestion.nonce)
  const current = registry.enrollmentHold(admin)
  assertImpact(current, activeImpact)
  assert.notEqual(current.revision, before.revision)
  assert.throws(() => registry.changeEnrollmentHold(admin, { action: 'pause', revision: before.revision }),
    { status: 409, code: 'stale-review' })
  assert.deepEqual(peer.enrollmentHold(admin), {
    ...current, scopeRevision: peer.me(admin).scopeRevision,
  })

  const codeAudit = () => db.prepare(
    "SELECT * FROM enrollment_code_audit WHERE result IN ('issued', 'consumed') ORDER BY rowid",
  ).all()
  const proofAudit = () => db.prepare(
    "SELECT * FROM enrollment_proof_audit WHERE result = 'verified' ORDER BY rowid",
  ).all()
  const consumed = () => db.prepare(`
    SELECT id, actor_hash, revision, verified_at, issued_at, expires_at, consumed_at, digest
    FROM enrollment_code WHERE consumed_at IS NOT NULL
  `).all()
  const history = () => ({ codes: codeAudit(), proofs: proofAudit(), used: consumed() })
  const saved = history()
  assert.deepEqual(saved.codes.map(row => row.result), ['issued', 'consumed', 'issued'])
  assert.equal(saved.proofs.length, 2)
  assert.equal(saved.used.length, 1)
  assert.equal(saved.used[0].digest, null)

  const paused = registry.changeEnrollmentHold(admin, { action: 'pause', revision: current.revision })
  assert.equal(paused.paused, true)
  assert.equal(paused.sequence, 1)
  assertImpact(paused, emptyImpact)
  assert.equal(review(peer).state, 'pending')
  assert.equal(db.prepare(
    "SELECT count(*) AS count FROM enrollment_review_audit WHERE id = ? AND action = 'invalidate'",
  ).get(asset.id).count, 1)

  const audits = () => db.prepare('SELECT * FROM enrollment_code_audit ORDER BY rowid').all().map(row => ({ ...row }))
  function assertCancelled(connection) {
    assert.equal(db.prepare('SELECT count(*) AS count FROM enrollment_proof').get().count, 0)
    assert.equal(db.prepare('SELECT count(*) AS count FROM enrollment_code WHERE digest IS NOT NULL').get().count, 0)
    assert.throws(() => verify(connection, other, replacement), conflict)
    assert.throws(() => connection.issueEnrollmentCode(admin, asset.id, unused.body), conflict)
    for (const { check } of [unused, used]) {
      const prior = audits()
      assert.throws(() => connection.checkEnrollmentCode(check), forbidden)
      assert.deepEqual(audits(), [...prior, {
        organization_id: null, site_id: null, id: null, actor_hash: null,
        result: 'failed', recorded_at: new Date(Date.now()).toISOString(),
      }])
    }
    assert.deepEqual(history(), saved)
    assert.equal(db.prepare('SELECT count(*) AS count FROM installation').get().count, 0)
  }

  assert.throws(() => approve(peer, review(peer).revision), conflict)
  assert.throws(() => challenge(peer, admin, review(peer).revision), conflict)
  assertCancelled(peer)

  const prior = audits()
  db.exec(`CREATE TABLE rollback_probe (value INTEGER);
    CREATE TRIGGER ignore_failure BEFORE INSERT ON enrollment_code_audit WHEN NEW.result = 'failed'
    BEGIN INSERT INTO rollback_probe VALUES (1); SELECT RAISE(IGNORE); END;`)
  assert.throws(() => peer.checkEnrollmentCode(unused.check), { status: 503, code: 'unavailable' })
  assert.deepEqual(db.prepare('SELECT * FROM rollback_probe').all(), [])
  assert.deepEqual(audits(), prior)
  db.exec('DROP TRIGGER ignore_failure')
  close(peer)
  close(registry)

  const reopened = open()
  assert.deepEqual(reopened.enrollmentHold(admin), {
    ...paused, scopeRevision: reopened.me(admin).scopeRevision,
  })
  assertCancelled(reopened)
  t.mock.timers.tick(1)
  const resumed = reopened.changeEnrollmentHold(admin, { action: 'resume', revision: paused.revision })
  assert.equal(resumed.paused, false)
  assert.equal(resumed.sequence, 2)
  assertImpact(resumed, emptyImpact)
  assert.equal(review(reopened).state, 'pending')
  assert.throws(() => approve(reopened, approved.revision), conflict)
  assert.equal(approve(reopened, review(reopened).revision).state, 'approved')
  assertCancelled(reopened)
})
