import assert from 'node:assert/strict'
import { createHash, generateKeyPairSync, sign } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { createRegistry } from './registry.mjs'
import { prepareSchema } from './registry/enrollment-code-status.mjs'
import { enrollmentCodeRoutes } from './server/enrollment-code.mjs'
import { RequestError } from './server/http.mjs'

const organization = { id: '합성 조직', label: 'Organization' }
const asset = { id: 'planned', site: '합성 사업장', name: 'Planned device' }
const admin = { id: 'a', label: 'Admin', role: 'admin', issuer: 'synthetic', subject: 'admin', sites: [] }
const other = { ...admin, id: 'b', subject: 'other' }
const viewer = { ...admin, role: 'viewer' }
const readOnly = { ...viewer, id: 'reader', subject: 'reader' }
const stale = { status: 409, code: 'stale-enrollment-code' }
const forbidden = { status: 403, code: 'forbidden' }
const invalid = { status: 400, code: 'invalid-enrollment-code' }

function fixture(t) {
  t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 0, 1) })
  const directory = mkdtempSync(join(tmpdir(), 'rete-enrollment-code-'))
  const path = join(directory, 'fleet.sqlite')
  const db = new DatabaseSync(path)
  let privateKey, spki, spkiSha256
  function rotateKey() {
    const pair = generateKeyPairSync('ed25519')
    privateKey = pair.privateKey
    spki = pair.publicKey.export({ format: 'der', type: 'spki' })
    spkiSha256 = createHash('sha256').update(spki).digest('hex')
  }
  rotateKey()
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
      db: path, organization, members: [admin, other, readOnly], devices: [],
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
  return { db, open, close, rotateKey, review, challenge, proof, checkBody, issue }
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

test('consumption through one open registry prevents reuse through another and after restart', t => {
  const { db, open, close, review, proof, checkBody, issue } = fixture(t)
  const first = open()
  const second = open()
  const { revision } = review(first, 'approve')
  const check = checkBody(issue(first, proof(first, revision)))

  assert.deepEqual(first.checkEnrollmentCode(check), { consumed: true })
  assert.throws(() => second.checkEnrollmentCode(check), forbidden)
  close(first)
  close(second)

  const reopened = open()
  assert.equal(status(reopened).state, 'consumed')
  assert.throws(() => reopened.checkEnrollmentCode(check), forbidden)
  assert.equal(db.prepare("SELECT count(*) AS count FROM enrollment_code_audit WHERE result = 'consumed'").get().count, 1)
  assert.equal(db.prepare('SELECT count(*) AS count FROM installation').get().count, 0)
})

test('revocation through one open registry blocks consumption through another after approval is restored', t => {
  const { db, open, close, rotateKey, review, proof, checkBody, issue } = fixture(t)
  const first = open()
  const second = open()
  const { revision } = review(first, 'approve')
  const check = checkBody(issue(first, proof(first, revision)))
  assert.equal(status(second).state, 'pending')

  assert.equal(review(first, 'revoke').state, 'revoked')
  assert.throws(() => second.checkEnrollmentCode(check), forbidden)
  close(first)
  close(second)

  // Revoked keys stay revoked. Restore approval with a new key for the same asset.
  rotateKey()
  const restored = open()
  assert.equal(review(restored, 'approve').state, 'approved')
  assert.throws(() => restored.checkEnrollmentCode(check), forbidden)
  assert.equal(db.prepare("SELECT count(*) AS count FROM enrollment_code_audit WHERE result = 'consumed'").get().count, 0)
  assert.equal(db.prepare('SELECT count(*) AS count FROM installation').get().count, 0)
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
      assert.throws(() => status(registry), missing)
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
    assert.throws(() => status(old), missing)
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

for (const [cleanup, trigger] of Object.entries({
  proof: 'BEFORE DELETE ON enrollment_proof',
  code: 'BEFORE UPDATE OF digest ON enrollment_code WHEN OLD.digest IS NOT NULL AND NEW.digest IS NULL',
})) {
  test(`revocation rolls back when ${cleanup} cleanup is ignored`, t => {
    const { db, open, close, review, proof, checkBody, issue } = fixture(t)
    let registry = open()
    const approved = review(registry, 'approve')
    const body = proof(registry, approved.revision)
    const check = checkBody(issue(registry, body))
    const proofs = db.prepare('SELECT count(*) AS count FROM enrollment_proof WHERE id = ?')
    const activeCodes = db.prepare('SELECT count(*) AS count FROM enrollment_code WHERE id = ? AND digest IS NOT NULL')
    const cleanupCounts = () => [proofs.get(asset.id).count, activeCodes.get(asset.id).count]
    assert.deepEqual(cleanupCounts(), [1, 1])

    db.exec(`CREATE TRIGGER ignore_revoke_cleanup ${trigger} BEGIN SELECT RAISE(IGNORE); END;`)
    assert.throws(() => review(registry, 'revoke'), { status: 503, code: 'unavailable' })
    assert.deepEqual(registry.enrollmentReview(admin, asset.id), approved)
    assert.deepEqual(cleanupCounts(), [1, 1])

    db.exec('DROP TRIGGER ignore_revoke_cleanup')
    assert.equal(review(registry, 'revoke').state, 'revoked')
    assert.deepEqual(cleanupCounts(), [0, 0])
    close(registry)
    registry = open()
    assert.equal(registry.enrollmentReview(admin, asset.id).state, 'revoked')
    assert.deepEqual(cleanupCounts(), [0, 0])
    assert.throws(() => registry.checkEnrollmentCode(check), forbidden)
    assert.throws(() => issue(registry, body), stale)
  })
}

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

for (const [fault, [timing, mutation]] of Object.entries({
  ignore: ['BEFORE', 'SELECT RAISE(IGNORE)'],
  delete: ['AFTER', 'DELETE FROM enrollment_code_audit WHERE rowid = NEW.rowid'],
  alter: ['AFTER', "UPDATE enrollment_code_audit SET recorded_at = 'altered' WHERE rowid = NEW.rowid"],
  extra: ['AFTER', 'INSERT INTO audit_side_effect VALUES (1)'],
})) {
  for (const result of ['issued', 'consumed', 'failed']) {
    test(`${result} audit ${fault} rolls back and allows retry`, t => {
      const { db, open, review, proof, checkBody, issue } = fixture(t)
      const registry = open()
      const { revision } = review(registry, 'approve')
      const original = checkBody(issue(registry, proof(registry, revision)))
      const replacement = proof(registry, revision, other)
      const check = body => registry.checkEnrollmentCode(body)
      const attempt = {
        issued: () => issue(registry, replacement, other),
        consumed: () => check(original),
        failed: () => check({}),
      }[result]

      db.exec(`
        CREATE TABLE audit_side_effect (value INTEGER NOT NULL) STRICT;
        CREATE TRIGGER break_code_audit ${timing} INSERT ON enrollment_code_audit
        WHEN NEW.result = '${result}'
        BEGIN ${mutation}; END;
      `)
      const snapshot = () => [
        db.prepare('SELECT * FROM enrollment_code ORDER BY rowid').all(),
        db.prepare('SELECT * FROM enrollment_code_audit ORDER BY rowid').all(),
        db.prepare('SELECT * FROM enrollment_code_clock').all(),
        db.prepare('SELECT * FROM audit_side_effect').all(),
      ]
      const before = snapshot()
      t.mock.timers.tick(1)
      assert.throws(attempt, { status: 503, code: 'unavailable' })
      assert.deepEqual(snapshot(), before)
      db.exec('DROP TRIGGER break_code_audit')

      let active = original
      if (result === 'issued') active = checkBody(attempt())
      if (result === 'failed') assert.throws(attempt, invalid)
      assert.equal(db.prepare('SELECT result FROM enrollment_code_audit ORDER BY rowid DESC LIMIT 1').get().result,
        result === 'failed' ? 'failed' : 'issued')
      if (result === 'issued') assert.throws(() => check(original), forbidden)
      assert.deepEqual(check(active), { consumed: true })
      assert.equal(db.prepare('SELECT result FROM enrollment_code_audit ORDER BY rowid DESC LIMIT 1').get().result, 'consumed')
      assert.throws(() => check(active), forbidden)
    })
  }
}

const missing = { status: 404, code: 'not-found' }
const status = (registry, member = admin) => registry.enrollmentCodeStatus(member, asset.id)

test('registration and retirement do not restore enrollment credentials for the same planned ID', t => {
  const { db, open, close, review, challenge, proof, checkBody, issue } = fixture(t)
  let registry = open()
  const pending = registry.enrollmentReview(admin, asset.id)
  const approve = { action: 'approve', revision: pending.revision, spkiSha256: pending.spkiSha256 }
  const approved = registry.enrollmentReview(admin, asset.id, approve)
  const oldProof = proof(registry, approved.revision)
  const oldCheck = checkBody(issue(registry, oldProof))
  assert.equal(status(registry).state, 'pending')
  close(registry)

  const unplanned = { plannedAssets: [], enrollmentCandidates: [] }
  const device = { ...asset, generation: 1, fingerprint: 'c'.repeat(64) }
  registry = open({ ...unplanned, devices: [device] })
  assert.equal(registry.detail(admin, asset.id).device.enrollment.events[0].kind, 'registered')
  assert.throws(() => registry.enrollmentReview(admin, asset.id), missing)
  close(registry)

  registry = open(unplanned)
  const [retired] = registry.retired(admin, new URLSearchParams()).items
  assert.equal(retired.id, asset.id)
  assert.deepEqual(retired.events.map(event => event.kind), ['retired', 'registered'])
  close(registry)

  // Synthetic fixture only: retained installations normally prevent reusing an ID as a planned asset.
  assert.throws(() => open(), { status: 400, code: 'invalid-planned-assets' })
  assert.equal(db.prepare('DELETE FROM installation WHERE id = ? AND active = 0').run(asset.id).changes, 1)
  registry = open()
  const restored = registry.enrollmentReview(admin, asset.id)
  assert.equal(restored.state, 'pending')
  assert.equal(restored.spkiSha256, pending.spkiSha256)
  assert.notEqual(restored.revision, pending.revision)
  assert.throws(() => registry.enrollmentReview(admin, asset.id, approve),
    { status: 409, code: 'stale-enrollment-review' })
  assert.throws(() => status(registry), missing)
  assert.throws(() => registry.checkEnrollmentCode(oldCheck), forbidden)

  const freshApproval = review(registry, 'approve')
  assert.notEqual(freshApproval.revision, approved.revision)
  assert.throws(() => challenge(registry, approved.revision), { status: 409, code: 'stale-enrollment-proof' })
  assert.equal(registry.enrollmentProof(admin, asset.id).state, 'none')
  assert.throws(() => status(registry), missing)
  const freshProof = proof(registry, freshApproval.revision)
  assert.throws(() => issue(registry, oldProof), stale)
  assert.throws(() => registry.checkEnrollmentCode(oldCheck), forbidden)
  assert.deepEqual(registry.checkEnrollmentCode(checkBody(issue(registry, freshProof))), { consumed: true })
})

async function getStatus(registry, member = admin) {
  const url = '/api/management/enrollment-code-status/' + asset.id
  const scopeRevision = registry.me(member).scopeRevision
  const req = { url, method: 'GET', headers: {}, headersDistinct: {
    'x-rete-scope-revision': [scopeRevision],
  } }
  const response = {}
  const res = {
    setHeader() {},
    writeHead(code) { response.status = code },
    end(payload) { response.body = JSON.parse(payload) },
  }
  try {
    await enrollmentCodeRoutes(registry, 'https://console.localhost:9443', {}, () => member)(url)(req, res)
  } catch (error) {
    if (!(error instanceof RequestError) &&
        !(error instanceof Error && error.status === missing.status && error.code === missing.code)) throw error
    return { status: error.status, body: { code: error.code } }
  }
  return response
}

test('status returns exact states for each verified actor and keeps consumption across restart and expiry', t => {
  const { db, open, close, review, proof, checkBody, issue } = fixture(t)
  let registry = open()
  assert.throws(() => status(registry), missing)
  const { revision } = review(registry, 'approve')
  assert.throws(() => status(registry), missing)
  assert.throws(() => status(registry, readOnly), forbidden)
  const body = proof(registry, revision)
  const expected = {
    scopeRevision: registry.me(admin).scopeRevision,
    id: asset.id, organizationId: organization.id, siteId: asset.site, ...body,
    asOf: new Date().toISOString(), state: 'none', issuedAt: null, expiresAt: null, consumedAt: null,
  }
  assert.deepEqual(status(registry), expected)
  const receipt = issue(registry, body)
  const { issuedAt, expiresAt } = receipt
  const check = checkBody(receipt)
  assert.throws(() => status(registry, other), missing)
  proof(registry, revision, other)
  assert.deepEqual(status(registry, other), { ...expected, scopeRevision: registry.me(other).scopeRevision })

  const snapshot = () => [
    db.prepare('SELECT * FROM enrollment_code').all(),
    db.prepare('SELECT * FROM enrollment_code_clock').all(),
    db.prepare('SELECT * FROM enrollment_code_audit').all(),
  ]
  const before = snapshot()
  t.mock.timers.tick(1)
  const asOf = new Date().toISOString()
  assert.deepEqual(status(registry), { ...expected, asOf, state: 'pending', issuedAt, expiresAt })
  assert.deepEqual(snapshot(), before)
  const audit = db.prepare('SELECT organization_id, site_id, id, actor_hash, recorded_at FROM enrollment_code_status_audit ORDER BY rowid').all()
  const { actor_hash } = db.prepare('SELECT actor_hash FROM enrollment_code').get()
  assert.equal(audit.length, 3)
  assert.deepEqual({ ...audit[2] }, {
    organization_id: organization.id, site_id: asset.site, id: asset.id, actor_hash, recorded_at: asOf,
  })

  assert.deepEqual(registry.checkEnrollmentCode(check), { consumed: true })
  const consumed = { ...expected, asOf, state: 'consumed', issuedAt, expiresAt, consumedAt: asOf }
  assert.deepEqual(status(registry), consumed)
  close(registry)
  t.mock.timers.setTime(Date.parse(expiresAt))
  registry = open()
  assert.deepEqual(status(registry), { ...consumed, scopeRevision: registry.me(admin).scopeRevision, asOf: expiresAt })
})

function restoreLegacySchema(db) {
  db.exec(`
    DROP TRIGGER enrollment_code_status_proof_deleted;
    DROP TRIGGER enrollment_code_status_proof_changed;
    DROP TABLE enrollment_code_status_audit;
    ALTER TABLE enrollment_code DROP COLUMN consumed_at;
    ALTER TABLE enrollment_code DROP COLUMN detached;
  `)
}

for (const evidence of ['unique', 'duplicate', 'missing']) {
  test(`legacy status migration with ${evidence} verification evidence`, t => {
    const { db, open, close, review, proof, issue, checkBody } = fixture(t)
    let registry = open()
    const { revision } = review(registry, 'approve')
    const body = proof(registry, revision)
    const receipt = issue(registry, body)
    proof(registry, revision, other)
    if (evidence === 'duplicate') assert.deepEqual(proof(registry, revision), body)
    close(registry)
    restoreLegacySchema(db)
    if (evidence === 'missing') db.exec("DELETE FROM enrollment_proof_audit WHERE result = 'verified'")
    const credential = db.prepare('SELECT digest FROM enrollment_code')
    const before = credential.get()
    prepareSchema(db)
    assert.deepEqual(credential.get(), before)
    assert.equal(db.prepare('SELECT detached FROM enrollment_code').get().detached, evidence === 'unique' ? 0 : 1)
    registry = open()
    if (evidence === 'unique') assert.equal(status(registry).state, 'pending')
    else assert.throws(() => status(registry), { status: 404, code: 'not-found' })
    if (evidence === 'unique') assert.deepEqual(registry.checkEnrollmentCode(checkBody(receipt)), { consumed: true })
  })
}

test('legacy NULL digest without consumption timestamp is inactive until the exact expiry boundary', t => {
  const { db, open, close, review, proof, checkBody, issue } = fixture(t)
  let registry = open()
  const { revision } = review(registry, 'approve')
  const receipt = issue(registry, proof(registry, revision))
  const { issuedAt, expiresAt } = receipt
  assert.deepEqual(registry.checkEnrollmentCode(checkBody(receipt)), { consumed: true })
  close(registry)
  restoreLegacySchema(db)
  registry = open()
  t.mock.timers.setTime(Date.parse(expiresAt) - 1)
  const before = status(registry)
  assert.deepEqual([before.state, before.issuedAt, before.expiresAt, before.consumedAt],
    ['inactive', issuedAt, expiresAt, null])
  t.mock.timers.tick(1)
  assert.deepEqual(status(registry), { ...before, asOf: expiresAt, state: 'elapsed' })
})

test('expiry status persists a clock floor without changing the code or write clock', t => {
  const { db, open, close, review, proof, checkBody, issue } = fixture(t)
  let registry = open()
  const { revision } = review(registry, 'approve')
  const receipt = issue(registry, proof(registry, revision))
  const check = checkBody(receipt)
  const clock = db.prepare('SELECT observed_at FROM enrollment_code_clock')
  const before = clock.get()
  t.mock.timers.setTime(Date.parse(receipt.expiresAt) - 1)
  assert.equal(status(registry).state, 'pending')
  t.mock.timers.tick(1)
  assert.equal(status(registry).state, 'elapsed')
  assert.deepEqual(clock.get(), before)
  assert.equal(db.prepare('SELECT digest IS NOT NULL AS active FROM enrollment_code').get().active, 1)
  close(registry)
  t.mock.timers.setTime(Date.parse(receipt.expiresAt) - 1)
  registry = open()
  assert.throws(() => status(registry), { status: 503 })
  assert.throws(() => registry.checkEnrollmentCode(check), forbidden)
  const otherProof = proof(registry, revision, other)
  assert.throws(() => issue(registry, otherProof, other), stale)
  t.mock.timers.setTime(Date.parse(receipt.expiresAt))
  assert.equal(issue(registry, otherProof, other).issuedAt, receipt.expiresAt)
})

test('same-millisecond re-verification does not reattach old issuance to GET', async t => {
  const { open, close, rotateKey, review, proof, checkBody, issue } = fixture(t)
  let registry = open()
  const { revision } = review(registry, 'approve')
  const body = proof(registry, revision)
  assert.deepEqual(registry.checkEnrollmentCode(checkBody(issue(registry, body))), { consumed: true })
  const response = await getStatus(registry)
  assert.equal(response.status, 200)
  assert.equal(response.body.state, 'consumed')

  assert.deepEqual(proof(registry, revision), body)
  close(registry)
  registry = open()
  assert.deepEqual(await getStatus(registry), { status: 404, body: { code: 'not-found' } })
  assert.throws(() => issue(registry, body), stale)

  review(registry, 'revoke')
  assert.deepEqual(await getStatus(registry), { status: 404, body: { code: 'not-found' } })
  close(registry)
  rotateKey()
  registry = open()
  const renewed = review(registry, 'approve')
  assert.deepEqual(await getStatus(registry), { status: 404, body: { code: 'not-found' } })
  t.mock.timers.tick(1)
  proof(registry, renewed.revision)
  assert.equal(status(registry).state, 'none')
})

for (const failure of ["RAISE(ABORT, 'synthetic audit failure')", 'RAISE(IGNORE)']) {
  test(`status and consumption require an audit row (${failure})`, async t => {
    const { db, open, review, proof, checkBody, issue } = fixture(t)
    const registry = open()
    const check = checkBody(issue(registry, proof(registry, review(registry, 'approve').revision)))
    db.exec(`
      CREATE TRIGGER reject_status_audit BEFORE INSERT ON enrollment_code_status_audit
      BEGIN SELECT ${failure}; END;
      CREATE TRIGGER reject_consume_audit BEFORE INSERT ON enrollment_code_audit
      WHEN NEW.result = 'consumed'
      BEGIN SELECT ${failure}; END;
    `)
    assert.deepEqual(await getStatus(registry), { status: 503, body: { code: 'unavailable' } })
    assert.equal(db.prepare('SELECT count(*) AS count FROM enrollment_code_status_audit').get().count, 0)
    assert.throws(() => registry.checkEnrollmentCode(check))
    db.exec('DROP TRIGGER reject_status_audit; DROP TRIGGER reject_consume_audit;')
    assert.equal(status(registry).state, 'pending')
    assert.deepEqual(registry.checkEnrollmentCode(check), { consumed: true })
    assert.equal(status(registry).state, 'consumed')
    assert.equal(db.prepare("SELECT count(*) AS count FROM enrollment_code_audit WHERE result = 'consumed'").get().count, 1)
  })
}

for (const [fault, statement] of Object.entries({
  deleted: 'DELETE FROM enrollment_code_status_audit WHERE rowid = NEW.rowid',
  altered: "UPDATE enrollment_code_status_audit SET organization_id = 'altered' WHERE rowid = NEW.rowid",
  duplicated: `INSERT INTO enrollment_code_status_audit (organization_id, site_id, id, actor_hash, recorded_at)
    VALUES (NEW.organization_id, NEW.site_id, NEW.id, NEW.actor_hash, NEW.recorded_at)`,
})) {
  test(`GET rejects a ${fault} status audit, rolls back and allows retry`, async t => {
    const { db, open, review, proof, issue } = fixture(t)
    const registry = open()
    issue(registry, proof(registry, review(registry, 'approve').revision))
    const expected = status(registry)
    const audits = db.prepare('SELECT rowid, * FROM enrollment_code_status_audit ORDER BY rowid')
    const codes = db.prepare('SELECT * FROM enrollment_code ORDER BY rowid')
    const clock = db.prepare('SELECT * FROM enrollment_code_clock')
    const before = { audits: audits.all(), codes: codes.all(), clock: clock.all() }

    t.mock.timers.tick(1)
    const asOf = new Date().toISOString()
    db.exec(`
      CREATE TRIGGER break_status_audit AFTER INSERT ON enrollment_code_status_audit
      BEGIN ${statement}; END;
    `)
    assert.deepEqual(await getStatus(registry), { status: 503, body: { code: 'unavailable' } })
    assert.deepEqual({ audits: audits.all(), codes: codes.all(), clock: clock.all() }, before)

    db.exec('DROP TRIGGER break_status_audit')
    assert.deepEqual(await getStatus(registry), { status: 200, body: { ...expected, asOf } })
    const rows = audits.all()
    assert.equal(rows.length, before.audits.length + 1)
    assert.deepEqual(rows.slice(0, -1), before.audits)
    assert.deepEqual({ ...rows.at(-1) }, {
      ...before.audits[0], rowid: rows.at(-1).rowid, recorded_at: asOf,
    })
  })
}

test('GET fails closed on deferred commit failure and leaves no lookup audit', async t => {
  const { db, open, review, proof } = fixture(t)
  const registry = open()
  proof(registry, review(registry, 'approve').revision)
  db.exec(`
    CREATE TABLE required_status_parent (id TEXT PRIMARY KEY) STRICT;
    DROP TABLE enrollment_code_status_audit;
    CREATE TABLE enrollment_code_status_audit (
      organization_id TEXT NOT NULL, site_id TEXT NOT NULL, id TEXT NOT NULL,
      actor_hash TEXT NOT NULL, recorded_at TEXT NOT NULL,
      FOREIGN KEY (id) REFERENCES required_status_parent(id) DEFERRABLE INITIALLY DEFERRED
    ) STRICT;
    CREATE INDEX enrollment_code_status_audit_clock ON enrollment_code_status_audit (recorded_at);
  `)
  assert.deepEqual(await getStatus(registry), { status: 503, body: { code: 'unavailable' } })
  assert.equal(db.prepare('SELECT count(*) AS count FROM enrollment_code_status_audit').get().count, 0)
  db.prepare('INSERT INTO required_status_parent (id) VALUES (?)').run(asset.id)
  assert.equal(status(registry).state, 'none')
  assert.equal(db.prepare('SELECT id FROM enrollment_code_status_audit').get().id, asset.id)
})

test('GET refuses inconsistent recorded expiry', async t => {
  const { db, open, review, proof, issue } = fixture(t)
  const registry = open()
  issue(registry, proof(registry, review(registry, 'approve').revision))
  db.exec('UPDATE enrollment_code SET expires_at = expires_at + 1')
  assert.deepEqual(await getStatus(registry), { status: 503, body: { code: 'unavailable' } })
  assert.equal(db.prepare('SELECT count(*) AS count FROM enrollment_code_status_audit').get().count, 0)
})
