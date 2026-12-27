import assert from 'node:assert/strict'
import { createHash, generateKeyPairSync, sign } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { createRegistry } from './registry.mjs'

const asset = { id: 'plan-a', name: 'Desk', site: '서울 2' }
const organization = { id: '테스트 조직', label: 'Organization' }
const admin = { id: 'a', label: 'Admin', role: 'admin', issuer: 'issuer', subject: 'admin', sites: [] }
const other = { ...admin, id: 'b', subject: 'other' }
const viewer = { ...admin, id: 'v', subject: 'viewer', role: 'viewer' }
const stale = { status: 409, code: 'stale-enrollment-proof' }

function fixture(t) {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519')
  const spki = publicKey.export({ format: 'der', type: 'spki' })
  const spkiSha256 = createHash('sha256').update(spki).digest('hex')
  const directory = mkdtempSync(join(tmpdir(), 'rete-enrollment-proof-'))
  const path = join(directory, 'fleet.sqlite')
  const db = new DatabaseSync(path)
  const registries = new Set()
  t.after(() => {
    for (const registry of registries) registry.close()
    db.close()
    rmSync(directory, { recursive: true, force: true })
  })
  function open(overrides) {
    const registry = createRegistry({
      db: path, organization, members: [admin, other, viewer], devices: [],
      sites: [{ id: asset.site, label: 'Site' }],
      plannedAssets: [asset], enrollmentCandidates: [{ id: asset.id, spkiSha256 }], ...overrides,
    })
    registries.add(registry)
    return registry
  }
  function close(registry) {
    registry.close()
    registries.delete(registry)
  }
  function review(registry, action) {
    const { revision } = registry.enrollmentReview(admin, asset.id)
    return registry.enrollmentReview(admin, asset.id, { action, revision, spkiSha256 })
  }
  function signed({ id, organizationId, siteId, revision, nonce, expiresAt }) {
    const message = JSON.stringify(['rete-enrollment-proof-v1', organizationId, siteId, id, revision, nonce, expiresAt])
    return {
      action: 'verify', revision, nonce, publicKey: spki.toString('base64url'),
      signature: sign(null, Buffer.from(message, 'utf8'), privateKey).toString('base64url'),
    }
  }
  return { db, open, close, review, signed }
}

function challenge(registry, revision, member = admin) {
  return registry.enrollmentProof(member, asset.id, { action: 'challenge', revision })
}

test('approval and permission gates, actor isolation, restart, replacement and replay', t => {
  const { db, open, close, review, signed } = fixture(t)
  let registry = open()
  assert.equal(registry.me(admin).enrollmentProofSupported, true)
  assert.equal(registry.me(viewer).enrollmentProofSupported, undefined)
  assert.throws(() => registry.enrollmentProof(viewer, asset.id), { status: 403 })
  assert.throws(() => registry.enrollmentProof(admin, 'missing'), { status: 404 })
  assert.throws(() => registry.enrollmentProof(admin, asset.id), stale)

  const { revision } = review(registry, 'approve')
  const none = {
    id: asset.id, organizationId: organization.id, siteId: asset.site, revision,
    state: 'none', nonce: null, expiresAt: null, verifiedAt: null,
  }
  assert.deepEqual(registry.enrollmentProof(admin, asset.id), none)
  const old = challenge(registry, revision)
  const pending = challenge(registry, revision)
  assert.match(pending.nonce, /^[a-f0-9]{64}$/)
  assert.notEqual(old.nonce, pending.nonce)
  assert.deepEqual(pending, { ...none, state: 'pending', nonce: pending.nonce, expiresAt: pending.expiresAt })
  assert.throws(() => registry.enrollmentProof(admin, asset.id, signed(old)), stale)
  assert.throws(() => registry.enrollmentProof(other, asset.id, signed(pending)), stale)
  assert.deepEqual(registry.enrollmentProof(other, asset.id), none)
  close(registry)

  registry = open()
  assert.deepEqual(registry.enrollmentProof(admin, asset.id), pending)
  const verified = registry.enrollmentProof(admin, asset.id, signed(pending))
  assert.equal(new Date(verified.verifiedAt).toISOString(), verified.verifiedAt)
  assert.deepEqual(verified, { ...none, state: 'verified', verifiedAt: verified.verifiedAt })
  assert.throws(() => registry.enrollmentProof(admin, asset.id, signed(pending)), stale)
  close(registry)

  registry = open()
  assert.deepEqual(registry.enrollmentProof(admin, asset.id), verified)
  assert.equal(db.prepare('SELECT nonce FROM enrollment_proof').get().nonce, null)
  const audit = db.prepare('SELECT * FROM enrollment_proof_audit ORDER BY rowid').all()
  assert.deepEqual(Object.keys(audit[0]).sort(), ['actor_hash', 'id', 'organization_id', 'recorded_at', 'result', 'site_id'])
  assert.deepEqual(audit.map(row => row.result), ['issued', 'issued', 'failed', 'failed', 'verified', 'failed'])
  assert.match(audit[0].actor_hash, /^[a-f0-9]{64}$/)
  assert.notEqual(audit[3].actor_hash, audit[0].actor_hash)
  assert.equal(challenge(registry, revision).state, 'pending')
})

test('strict command format and consumption on invalid DER, key type, fingerprint or signature', t => {
  const { open, review, signed } = fixture(t)
  const registry = open()
  const { revision } = review(registry, 'approve')
  const pending = challenge(registry, revision)
  const command = signed(pending)
  for (const invalid of [
    { ...command, extra: true }, { ...command, nonce: 'A' + command.nonce.slice(1) },
    { ...command, publicKey: command.publicKey + '=' },
    { ...command, signature: command.signature.slice(0, -1) + 'B' },
  ]) {
    assert.throws(() => registry.enrollmentProof(admin, asset.id, invalid),
      { status: 400, code: 'invalid-enrollment-proof' })
  }
  assert.deepEqual(registry.enrollmentProof(admin, asset.id), pending)
  const keyFor = type => generateKeyPairSync(type).publicKey.export({ format: 'der', type: 'spki' }).toString('base64url')
  for (const overrides of [
    { publicKey: Buffer.alloc(44).toString('base64url') },
    { publicKey: keyFor('x25519') },
    { publicKey: keyFor('ed25519') },
    { signature: Buffer.alloc(64).toString('base64url') },
  ]) {
    const current = challenge(registry, revision)
    assert.throws(() => registry.enrollmentProof(admin, asset.id, { ...signed(current), ...overrides }), stale)
    assert.equal(registry.enrollmentProof(admin, asset.id).state, 'none')
    assert.throws(() => registry.enrollmentProof(admin, asset.id, signed(current)), stale)
  }
})

test('GET and direct verify clear pending questions at expiry or after clock reversal', t => {
  const { db, open, review, signed } = fixture(t)
  const registry = open()
  const now = Date.parse('2026-01-01T00:00:00.000Z')
  t.mock.timers.enable({ apis: ['Date'], now })
  const { revision } = review(registry, 'approve')
  for (const boundary of ['expired', 'reversed']) {
    for (const method of ['get', 'verify']) {
      t.mock.timers.setTime(now)
      const pending = challenge(registry, revision)
      assert.ok(Date.parse(pending.expiresAt) - now < 600_000)
      t.mock.timers.setTime(boundary === 'expired' ? Date.parse(pending.expiresAt) : now - 1)
      if (method === 'get') assert.equal(registry.enrollmentProof(admin, asset.id).state, 'none')
      else assert.throws(() => registry.enrollmentProof(admin, asset.id, signed(pending)), stale)
      assert.equal(db.prepare('SELECT count(*) AS count FROM enrollment_proof').get().count, 0)
    }
  }
  t.mock.timers.setTime(now)
  const pending = challenge(registry, revision)
  t.mock.timers.setTime(Date.parse(pending.expiresAt) - 1)
  assert.equal(registry.enrollmentProof(admin, asset.id, signed(pending)).state, 'verified')
})

test('audit rollback preserves prior state and review triggers invalidate all actors', t => {
  const { db, open, review, signed } = fixture(t)
  const registry = open()
  const { revision } = review(registry, 'approve')
  const pending = challenge(registry, revision)
  challenge(registry, revision, other)
  db.exec(`CREATE TRIGGER refuse_proof_audit BEFORE INSERT ON enrollment_proof_audit
    BEGIN SELECT RAISE(ABORT, 'proof audit unavailable'); END`)
  for (const action of [
    () => challenge(registry, revision),
    () => registry.enrollmentProof(admin, asset.id, signed(pending)),
    () => registry.enrollmentProof(admin, asset.id, {
      ...signed(pending), signature: Buffer.alloc(64).toString('base64url'),
    }),
  ]) {
    assert.throws(action, /proof audit unavailable/)
    assert.deepEqual(registry.enrollmentProof(admin, asset.id), pending)
  }
  db.exec('DROP TRIGGER refuse_proof_audit')
  registry.enrollmentProof(admin, asset.id, signed(pending))
  db.exec(`CREATE TRIGGER refuse_review_audit BEFORE INSERT ON enrollment_review_audit
    BEGIN SELECT RAISE(ABORT, 'review audit unavailable'); END`)
  assert.throws(() => review(registry, 'revoke'), /review audit unavailable/)
  assert.equal(db.prepare('SELECT count(*) AS count FROM enrollment_proof').get().count, 2)
  db.exec('DROP TRIGGER refuse_review_audit')
  const replacement = open({ plannedAssets: [{ ...asset, name: 'Replacement' }] })
  assert.equal(db.prepare('SELECT count(*) AS count FROM enrollment_proof').get().count, 0)
  assert.throws(() => registry.enrollmentProof(admin, asset.id, signed(pending)), stale)
  const approved = review(replacement, 'approve')
  assert.notEqual(approved.revision, revision)
  const replacementQuestion = challenge(replacement, approved.revision)
  challenge(replacement, approved.revision, other)
  review(replacement, 'revoke')
  assert.equal(db.prepare('SELECT count(*) AS count FROM enrollment_proof').get().count, 0)
  assert.throws(() => replacement.enrollmentProof(admin, asset.id, signed(replacementQuestion)), stale)
  const disabled = open({ enrollmentCandidates: [] })
  assert.equal(disabled.me(admin).enrollmentProofSupported, undefined)
})
