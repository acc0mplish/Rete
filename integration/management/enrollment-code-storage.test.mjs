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
  return { prepareIssue, prepareCheck, rejectWrite, expectAudit }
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
