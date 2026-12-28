import assert from 'node:assert/strict'
import { createHash, generateKeyPairSync, sign } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { createRegistry } from './registry.mjs'

const organization = { id: 'synthetic-org', label: 'Organization' }
const asset = { id: 'planned', site: 'synthetic-site', name: 'Planned device' }
const admin = { id: 'a', label: 'Admin', role: 'admin', issuer: 'synthetic', subject: 'admin', sites: [] }
const other = { ...admin, id: 'b', subject: 'other' }
const unavailable = { status: 503, code: 'unavailable' }
const forbidden = { status: 403, code: 'forbidden' }

function fixture(t) {
  t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 0, 1) })
  const { privateKey, publicKey } = generateKeyPairSync('ed25519')
  const spki = publicKey.export({ format: 'der', type: 'spki' })
  const spkiSha256 = createHash('sha256').update(spki).digest('hex')
  const signature = message => sign(null, Buffer.from(JSON.stringify(message)), privateKey).toString('base64url')
  const directory = mkdtempSync(join(tmpdir(), 'rete-enrollment-code-storage-'))
  const path = join(directory, 'fleet.sqlite')
  let db, registry
  t.after(() => {
    registry?.close()
    db?.close()
    rmSync(directory, { recursive: true, force: true })
  })
  db = new DatabaseSync(path)
  registry = createRegistry({
    db: path, organization, members: [admin, other], devices: [],
    sites: [{ id: asset.site, label: 'Site' }], developmentEnrollmentCodes: true,
    plannedAssets: [asset], enrollmentCandidates: [{ id: asset.id, spkiSha256 }],
  })
  const pending = registry.enrollmentReview(admin, asset.id)
  const { revision } = registry.enrollmentReview(admin, asset.id, {
    action: 'approve', revision: pending.revision, spkiSha256,
  })
  function prepareIssue(member = admin) {
    const { id, organizationId, siteId, nonce, expiresAt } =
      registry.enrollmentProof(member, asset.id, { action: 'challenge', revision })
    const { verifiedAt } = registry.enrollmentProof(member, id, {
      action: 'verify', revision, nonce, publicKey: spki.toString('base64url'),
      signature: signature(['rete-enrollment-proof-v1', organizationId, siteId, id, revision, nonce, expiresAt]),
    })
    return () => registry.issueEnrollmentCode(member, id, { revision, verifiedAt })
  }
  function prepareCheck({ id, organizationId, siteId, code }) {
    const body = {
      id, organizationId, siteId, revision, code, publicKey: spki.toString('base64url'),
      signature: signature(['rete-development-enrollment-code-v1', organizationId, siteId, id, revision, code]),
    }
    return () => registry.checkEnrollmentCode(body)
  }
  const audit = () => db.prepare('SELECT rowid, * FROM enrollment_code_audit ORDER BY rowid').all()
  function snapshot() {
    return {
      codes: db.prepare('SELECT rowid, * FROM enrollment_code ORDER BY rowid').all(),
      clock: db.prepare('SELECT * FROM enrollment_code_clock').all(),
      audit: audit(),
    }
  }
  function rejectWrite(trigger, attempt) {
    const before = snapshot()
    t.mock.timers.tick(1)
    db.exec(`CREATE TRIGGER storage_fault ${trigger}`)
    try {
      assert.throws(attempt, unavailable)
      assert.deepEqual(snapshot(), before)
    } finally {
      db.exec('DROP TRIGGER storage_fault')
    }
  }
  function expectAudit(...results) {
    assert.deepEqual(audit().map(row => row.result), results)
  }
  return { db, prepareIssue, prepareCheck, snapshot, rejectWrite, expectAudit }
}

for (const [name, trigger] of [
  ['ignored', 'BEFORE INSERT ON enrollment_code BEGIN SELECT RAISE(IGNORE); END'],
  ['altered', `AFTER INSERT ON enrollment_code
    BEGIN UPDATE enrollment_code SET expires_at = NEW.expires_at + 1 WHERE rowid = NEW.rowid; END`],
]) {
  test(`${name} code insertion rolls back and permits retry`, t => {
    const { prepareIssue, prepareCheck, rejectWrite, expectAudit } = fixture(t)
    const issue = prepareIssue()
    rejectWrite(trigger, issue)
    assert.deepEqual(prepareCheck(issue())(), { consumed: true })
    expectAudit('issued', 'consumed')
  })
}

for (const [name, trigger] of [
  ['ignored', 'BEFORE UPDATE ON enrollment_code_clock BEGIN SELECT RAISE(IGNORE); END'],
  ['altered', `AFTER UPDATE ON enrollment_code_clock
    BEGIN UPDATE enrollment_code_clock SET observed_at = OLD.observed_at WHERE singleton = NEW.singleton; END`],
]) {
  test(`${name} clock save rolls back and permits retry`, t => {
    const { prepareIssue, prepareCheck, rejectWrite, expectAudit } = fixture(t)
    const check = prepareCheck(prepareIssue()())
    rejectWrite(trigger, check)
    assert.deepEqual(check(), { consumed: true })
    expectAudit('issued', 'consumed')
  })
}

for (const [name, mutate] of [
  ['extended expiry', saved => [saved.expires_at + 1, saved.digest]],
  ['shortened expiry at the observed time', saved => [saved.issued_at + 1, saved.digest]],
  ['short digest', saved => [saved.expires_at, saved.digest.subarray(0, -1)]],
]) {
  test(`${name} fails closed and allows consumption after repair`, t => {
    const { db, prepareIssue, prepareCheck, snapshot, expectAudit } = fixture(t)
    const issued = prepareIssue()()
    const check = prepareCheck(issued)
    const [saved] = snapshot().codes
    const update = db.prepare('UPDATE enrollment_code SET expires_at = ?, digest = ? WHERE rowid = ?')
    update.run(...mutate(saved), saved.rowid)
    t.mock.timers.tick(1)
    const corrupted = snapshot()
    assert.throws(check, unavailable)
    assert.deepEqual(snapshot(), corrupted)
    update.run(saved.expires_at, saved.digest, saved.rowid)
    assert.deepEqual(check(), { consumed: true })
    expectAudit('issued', 'consumed')
  })
}

const ignoreDigestClear = `BEFORE UPDATE OF digest ON enrollment_code
  WHEN OLD.digest IS NOT NULL AND NEW.digest IS NULL
  BEGIN SELECT RAISE(IGNORE); END`

for (const [name, trigger] of [
  ['ignored', ignoreDigestClear],
  ['with a side effect', `AFTER UPDATE OF digest ON enrollment_code
    WHEN OLD.digest IS NOT NULL AND NEW.digest IS NULL
    BEGIN UPDATE enrollment_code SET expires_at = OLD.expires_at + 1 WHERE rowid = NEW.rowid; END`],
]) {
  test(`expiry cleanup ${name} rolls back at the expiry boundary`, t => {
    const { prepareIssue, prepareCheck, snapshot, rejectWrite, expectAudit } = fixture(t)
    const issued = prepareIssue()()
    const check = prepareCheck(issued)
    const expiresAt = Date.parse(issued.expiresAt)
    t.mock.timers.setTime(expiresAt - 1)
    rejectWrite(trigger, check)
    assert.equal(Date.now(), expiresAt)
    assert.throws(check, forbidden)
    const [elapsed] = snapshot().codes
    assert.equal(elapsed.digest, null)
    assert.equal(elapsed.consumed_at, null)
    assert.equal(elapsed.expires_at, expiresAt)
    assert.deepEqual(prepareCheck(prepareIssue(other)())(), { consumed: true })
    expectAudit('issued', 'failed', 'issued', 'consumed')
  })
}

test('a code is consumable one millisecond before expiry', t => {
  const { prepareIssue, prepareCheck, expectAudit } = fixture(t)
  const issued = prepareIssue()()
  t.mock.timers.setTime(Date.parse(issued.expiresAt) - 1)
  assert.deepEqual(prepareCheck(issued)(), { consumed: true })
  expectAudit('issued', 'consumed')
})

test('ignored clock rollback cleanup rolls back and permits invalidation on retry', t => {
  const { prepareIssue, prepareCheck, snapshot, rejectWrite, expectAudit } = fixture(t)
  const issued = prepareIssue()()
  const check = prepareCheck(issued)
  const issuedAt = Date.parse(issued.issuedAt)
  const { clock } = snapshot()
  t.mock.timers.setTime(issuedAt - 2)
  rejectWrite(ignoreDigestClear, check)
  assert.throws(check, forbidden)
  const { codes: [invalidated], clock: after } = snapshot()
  assert.equal(invalidated.digest, null)
  assert.equal(invalidated.consumed_at, null)
  assert.deepEqual(after, clock)
  t.mock.timers.setTime(issuedAt)
  assert.deepEqual(prepareCheck(prepareIssue(other)())(), { consumed: true })
  expectAudit('issued', 'failed', 'issued', 'consumed')
})

test('ignored replacement invalidation rolls back and permits retry', t => {
  const { prepareIssue, prepareCheck, rejectWrite, expectAudit } = fixture(t)
  const oldCheck = prepareCheck(prepareIssue()())
  const replace = prepareIssue(other)
  rejectWrite(`BEFORE UPDATE OF digest ON enrollment_code
    WHEN OLD.digest IS NOT NULL AND NEW.digest IS NULL
    BEGIN SELECT RAISE(IGNORE); END`, replace)
  const newCheck = prepareCheck(replace())
  assert.throws(oldCheck, { status: 403, code: 'forbidden' })
  assert.deepEqual(newCheck(), { consumed: true })
  expectAudit('issued', 'issued', 'failed', 'consumed')
})

for (const [name, action] of [
  ['altered', 'UPDATE enrollment_code SET consumed_at = NULL, digest = OLD.digest WHERE rowid = NEW.rowid'],
  ['deleted', 'DELETE FROM enrollment_code WHERE rowid = NEW.rowid'],
]) {
  test(`${name} consumption row rolls back and permits retry`, t => {
    const { prepareIssue, prepareCheck, rejectWrite, expectAudit } = fixture(t)
    const check = prepareCheck(prepareIssue()())
    rejectWrite(`AFTER UPDATE OF consumed_at ON enrollment_code BEGIN ${action}; END`, check)
    assert.deepEqual(check(), { consumed: true })
    assert.throws(check, { status: 403, code: 'forbidden' })
    expectAudit('issued', 'consumed', 'failed')
  })
}
