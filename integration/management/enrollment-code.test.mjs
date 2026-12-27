import assert from 'node:assert/strict'
import { createHash, generateKeyPairSync, sign } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { createRegistry } from './registry.mjs'

const organization = { id: '합성 조직', label: 'Organization' }
const asset = { id: 'planned', site: '합성 사업장', name: 'Planned device' }
const admin = { id: 'a', label: 'Admin', role: 'admin', issuer: 'synthetic', subject: 'admin', sites: [] }
const other = { ...admin, id: 'b', subject: 'other' }
const viewer = { ...admin, role: 'viewer' }
const stale = { status: 409, code: 'stale-enrollment-code' }
const forbidden = { status: 403, code: 'forbidden' }
const invalid = { status: 400, code: 'invalid-enrollment-code' }

function fixture(t) {
  t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 0, 1) })
  const directory = mkdtempSync(join(tmpdir(), 'rete-enrollment-code-'))
  const path = join(directory, 'fleet.sqlite')
  const db = new DatabaseSync(path)
  const { privateKey, publicKey } = generateKeyPairSync('ed25519')
  const spki = publicKey.export({ format: 'der', type: 'spki' })
  const spkiSha256 = createHash('sha256').update(spki).digest('hex')
  const registries = new Set()
  function close(registry) {
    registry.close()
    registries.delete(registry)
  }
  t.after(() => {
    for (const registry of registries) close(registry)
    db.close()
    rmSync(directory, { recursive: true, force: true })
  })

  function open(overrides) {
    const registry = createRegistry({
      db: path, organization, members: [admin, other], devices: [],
      sites: [{ id: asset.site, label: 'Site' }], developmentEnrollmentCodes: true,
      plannedAssets: [asset], enrollmentCandidates: [{ id: asset.id, spkiSha256 }], ...overrides,
    })
    registries.add(registry)
    return registry
  }
  function review(registry, action) {
    const { revision } = registry.enrollmentReview(admin, asset.id)
    return registry.enrollmentReview(admin, asset.id, { action, revision, spkiSha256 })
  }
  function challenge(registry, revision, member = admin) {
    return registry.enrollmentProof(member, asset.id, { action: 'challenge', revision })
  }
  function signature(message) {
    return sign(null, Buffer.from(JSON.stringify(message), 'utf8'), privateKey).toString('base64url')
  }
  function proof(registry, revision, member = admin) {
    const { id, organizationId, siteId, nonce, expiresAt } = challenge(registry, revision, member)
    const { verifiedAt } = registry.enrollmentProof(member, id, {
      action: 'verify', revision, nonce, publicKey: spki.toString('base64url'),
      signature: signature(['rete-enrollment-proof-v1', organizationId, siteId, id, revision, nonce, expiresAt]),
    })
    return { revision, verifiedAt }
  }
  function checkBody({ id, organizationId, siteId, revision, code }) {
    return {
      id, organizationId, siteId, revision, code, publicKey: spki.toString('base64url'),
      signature: signature(['rete-development-enrollment-code-v1', organizationId, siteId, id, revision, code]),
    }
  }
  const issue = (registry, body, member = admin) => registry.issueEnrollmentCode(member, asset.id, body)
  return { db, open, close, review, challenge, proof, checkBody, issue }
}

test('one issuance per actor verification, one consumption across reopen, exact output and isolated state', t => {
  const { db, open, close, review, proof, checkBody, issue } = fixture(t)
  let registry = open()
  assert.equal(registry.me(admin).enrollmentCodeSupported, true)
  const { revision } = review(registry, 'approve')
  const body = proof(registry, revision)
  assert.throws(() => issue(registry, body, other), stale)
  assert.throws(() => issue(registry, { ...body, extra: true }), invalid)
  const receipt = issue(registry, body)
  assert.deepEqual(Object.keys(receipt).sort(),
    ['code', 'expiresAt', 'id', 'issuedAt', 'organizationId', 'revision', 'siteId', 'verifiedAt'])
  assert.ok(/^[0-9a-f]{32}$/.test(receipt.code))
  assert.equal(Date.parse(receipt.expiresAt) - Date.parse(receipt.issuedAt), 600_000)
  const saved = db.prepare('SELECT digest FROM enrollment_code').get()
  assert.equal(saved.digest.length, 32)
  assert.ok(!JSON.stringify(saved).includes(receipt.code))
  const check = checkBody(receipt)
  const before = registry.enrollmentProof(admin, asset.id)
  assert.throws(() => registry.checkEnrollmentCode({ ...check, signature: check.signature + '=' }), invalid)
  const badSignature = Buffer.from(check.signature, 'base64url')
  badSignature[0] ^= 1
  assert.throws(() => registry.checkEnrollmentCode({ ...check, signature: badSignature.toString('base64url') }), forbidden)
  close(registry)
  registry = open()
  assert.throws(() => issue(registry, body), stale)
  assert.deepEqual(registry.checkEnrollmentCode(check), { consumed: true })
  assert.throws(() => registry.checkEnrollmentCode(check), forbidden)
  assert.throws(() => issue(registry, body), stale)
  assert.ok(JSON.stringify(registry.enrollmentProof(admin, asset.id)) === JSON.stringify(before))
  assert.equal(registry.enrollmentReview(admin, asset.id).state, 'approved')
  assert.equal(db.prepare('SELECT count(*) AS count FROM installation').get().count, 0)
  assert.deepEqual(db.prepare('SELECT result FROM enrollment_code_audit ORDER BY rowid').all().map(row => row.result),
    ['failed', 'failed', 'issued', 'failed', 'failed', 'failed', 'consumed', 'failed', 'failed'])
})

test('new question, replacement and expiry invalidate without deleting issuance history', t => {
  const { open, review, challenge, proof, checkBody, issue } = fixture(t)
  const registry = open()
  const { revision } = review(registry, 'approve')
  const first = proof(registry, revision)
  const old = checkBody(issue(registry, first))
  challenge(registry, revision, other)
  const second = proof(registry, revision, other)
  const replaced = checkBody(issue(registry, second, other))
  assert.throws(() => registry.checkEnrollmentCode(old), forbidden)
  assert.throws(() => issue(registry, first), stale)
  challenge(registry, revision, other)
  assert.throws(() => registry.checkEnrollmentCode(replaced), forbidden)
  t.mock.timers.tick(1)
  const third = proof(registry, revision)
  const expiring = checkBody(issue(registry, third))
  t.mock.timers.tick(600_000)
  assert.throws(() => registry.checkEnrollmentCode(expiring), forbidden)
  assert.throws(() => issue(registry, third), stale)
})

for (const [name, overrides] of Object.entries({
  downgrade: { members: [viewer, other] },
  identity: { members: [{ ...admin, subject: 'replacement' }, other] },
  deletion: { enrollmentCandidates: [] },
  replacement: { enrollmentCandidates: [{ id: asset.id, spkiSha256: 'a'.repeat(64) }] },
  disabled: { developmentEnrollmentCodes: false },
})) {
  test(`startup ${name} invalidation survives configuration restoration`, t => {
    const { db, open, close, review, proof, checkBody, issue } = fixture(t)
    let registry = open()
    const body = proof(registry, review(registry, 'approve').revision)
    const check = checkBody(issue(registry, body))
    close(registry)
    registry = open(overrides)
    if (name === 'disabled') {
      assert.equal(registry.me(admin).enrollmentCodeSupported, undefined)
      const clock = db.prepare('SELECT observed_at FROM enrollment_code_clock')
      const audit = db.prepare('SELECT count(*) AS count FROM enrollment_code_audit')
      const before = [clock.get(), audit.get()]
      t.mock.timers.tick(1)
      assert.throws(() => issue(registry, body), { status: 404 })
      assert.throws(() => registry.checkEnrollmentCode(check), { status: 404 })
      assert.deepEqual([clock.get(), audit.get()], before)
    } else if (name === 'downgrade') {
      assert.equal(registry.me(admin).enrollmentCodeSupported, undefined)
      assert.throws(() => issue(registry, body), forbidden)
    }
    close(registry)
    registry = open()
    assert.throws(() => registry.checkEnrollmentCode(check), forbidden)
    assert.throws(() => issue(registry, body), stale)
  })
}

test('failed admin removal rolls back both generation and code invalidation', t => {
  const { db, open, review, proof, checkBody, issue } = fixture(t)
  const registry = open()
  const body = proof(registry, review(registry, 'approve').revision)
  const check = checkBody(issue(registry, body))
  db.exec(`
    CREATE TRIGGER reject_invalidation BEFORE UPDATE OF digest ON enrollment_code
    WHEN OLD.digest IS NOT NULL AND NEW.digest IS NULL
    BEGIN SELECT RAISE(ABORT, 'synthetic invalidation failure'); END;
  `)
  assert.throws(() => open({ members: [other] }), /synthetic invalidation failure/)
  db.exec('DROP TRIGGER reject_invalidation')
  assert.equal(registry.enrollmentCodesCurrent(), true)
  assert.deepEqual(registry.checkEnrollmentCode(check), { consumed: true })
})

test('concurrent registries share codes across equivalent admin configurations', t => {
  const { open, review, proof, checkBody, issue } = fixture(t)
  const first = open()
  const { revision } = review(first, 'approve')
  const check = checkBody(issue(first, proof(first, revision)))
  const second = open({ members: [other, { ...admin, label: 'Renamed' }] })
  assert.deepEqual(second.checkEnrollmentCode(check), { consumed: true })
  const next = checkBody(issue(first, proof(second, revision, other), other))
  assert.deepEqual(first.checkEnrollmentCode(next), { consumed: true })
})

for (const [change, overrides] of Object.entries({
  disable: { developmentEnrollmentCodes: false },
  removal: { members: [other] },
  replacement: { members: [{ ...admin, subject: 'replacement' }, other] },
})) {
  test(`concurrent ${change} and restoration permanently fence the old registry`, t => {
    const { db, open, review, proof, checkBody, issue } = fixture(t)
    const old = open()
    const { revision } = review(old, 'approve')
    const body = proof(old, revision)
    const version = db.prepare('PRAGMA data_version')
    const missing = { status: 404, code: 'not-found' }
    const changed = open(overrides)
    const before = version.get()
    assert.equal(old.enrollmentCodesCurrent(), false)
    assert.equal(changed.enrollmentCodesCurrent(), change !== 'disable')
    assert.throws(() => issue(old, body), missing)
    assert.deepEqual(version.get(), before)
    const restored = open()
    const fresh = proof(restored, revision, other)
    assert.throws(() => issue(old, fresh, other), missing)
    const check = checkBody(issue(restored, fresh, other))
    const issued = version.get()
    assert.equal(old.enrollmentCodesCurrent(), false)
    assert.equal(changed.enrollmentCodesCurrent(), false)
    assert.equal(restored.enrollmentCodesCurrent(), true)
    assert.throws(() => old.checkEnrollmentCode(check), missing)
    assert.deepEqual(version.get(), issued)
    assert.deepEqual(restored.checkEnrollmentCode(check), { consumed: true })
  })
}

test('approval revocation invalidates immediately', t => {
  const { open, review, proof, checkBody, issue } = fixture(t)
  const registry = open()
  const body = proof(registry, review(registry, 'approve').revision)
  const check = checkBody(issue(registry, body))
  review(registry, 'revoke')
  assert.throws(() => registry.checkEnrollmentCode(check), forbidden)
  assert.throws(() => issue(registry, body), stale)
})

test('clock high water survives restart and rollback invalidation survives recovery', t => {
  const { open, close, review, proof, checkBody, issue } = fixture(t)
  let registry = open()
  const body = proof(registry, review(registry, 'approve').revision)
  const check = checkBody(issue(registry, body))
  const issuedAt = Date.now()
  t.mock.timers.tick(20)
  assert.throws(() => registry.checkEnrollmentCode({}), invalid)
  close(registry)
  t.mock.timers.setTime(issuedAt + 10)
  registry = open()
  t.mock.timers.setTime(issuedAt + 21)
  assert.throws(() => registry.checkEnrollmentCode(check), forbidden)
  assert.throws(() => issue(registry, body), stale)
})

test('audit failure rolls back issuance, replacement and consumption', t => {
  const { db, open, review, proof, checkBody, issue } = fixture(t)
  const registry = open()
  const { revision } = review(registry, 'approve')
  const first = proof(registry, revision)
  const old = checkBody(issue(registry, first))
  const second = proof(registry, revision, other)
  db.exec(`
    CREATE TRIGGER reject_code_audit BEFORE INSERT ON enrollment_code_audit
    BEGIN SELECT RAISE(ABORT, 'synthetic audit failure'); END;
  `)
  assert.throws(() => issue(registry, second, other), /synthetic audit failure/)
  assert.throws(() => registry.checkEnrollmentCode(old), /synthetic audit failure/)
  db.exec('DROP TRIGGER reject_code_audit')
  assert.deepEqual(registry.checkEnrollmentCode(old), { consumed: true })
  assert.deepEqual(registry.checkEnrollmentCode(checkBody(issue(registry, second, other))), { consumed: true })
})
