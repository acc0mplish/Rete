import assert from 'node:assert/strict'
import { createHash, generateKeyPairSync, sign } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { createRegistry } from './registry.mjs'
import { admin, pc, unavailable } from './tests/trust-rollout-fixture.mjs'

const blocked = { code: 'ERR_SQLITE_ERROR', errcode: 1811 }
const id = 'planned'

function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), 'rete-writer-'))
  const path = join(directory, 'registry.sqlite')
  const db = new DatabaseSync(path)
  const handles = []
  t.after(() => {
    for (const registry of handles.reverse()) registry.close()
    db.close()
    rmSync(directory, { recursive: true, force: true })
  })
  const { publicKey, privateKey } = generateKeyPairSync('ed25519')
  const spki = publicKey.export({ type: 'spki', format: 'der' })
  const spkiSha256 = createHash('sha256').update(spki).digest('hex')
  function open(developmentEnrollmentCodes = false) {
    const registry = createRegistry({
      db: path, devices: [pc], members: [admin], developmentEnrollmentCodes,
      organization: { id: 'org', label: 'Fleet' }, sites: [{ id: 's1', label: 'Site' }],
      plannedAssets: [{ id, name: id, site: 's1' }], enrollmentCandidates: [{ id, spkiSha256 }],
    })
    handles.push(registry)
    return registry
  }
  function issue(registry, { revision, nonce, expiresAt }) {
    const message = ['rete-enrollment-proof-v1', 'org', 's1', id, revision, nonce, expiresAt]
    const signature = sign(null, Buffer.from(JSON.stringify(message)), privateKey).toString('base64url')
    const { verifiedAt } = registry.enrollmentProof(admin, id, {
      action: 'verify', revision, nonce, signature, publicKey: spki.toString('base64url'),
    })
    const { code } = registry.issueEnrollmentCode(admin, id, { revision, verifiedAt })
    assert.equal(registry.enrollmentCodeStatus(admin, id).state, 'pending')
    const payload = ['rete-development-enrollment-code-v1', 'org', 's1', id, revision, code]
    return {
      id, organizationId: 'org', siteId: 's1', revision, code, publicKey: spki.toString('base64url'),
      signature: sign(null, Buffer.from(JSON.stringify(payload)), privateKey).toString('base64url'),
    }
  }
  return { db, open, issue }
}

function change(registry, action) {
  return registry.changeEnrollmentHold(admin, { action, revision: registry.enrollmentHold(admin).revision })
}

function review(registry, action) {
  const { revision, spkiSha256 } = registry.enrollmentReview(admin, id)
  return registry.enrollmentReview(admin, id, { action, revision, spkiSha256 })
}

test('legacy prepared writes cannot clear fresh challenges or revoke after resume', t => {
  const { db, open } = fixture(t)
  const registry = open()
  const remove = db.prepare('DELETE FROM enrollment_proof WHERE id = ? AND actor_hash = ?')
  const revoke = db.prepare('UPDATE enrollment_review SET approved_by = NULL, approved_at = NULL WHERE id = ?')
  const audit = db.prepare(`INSERT INTO enrollment_review_audit
    (organization_id, id, site_id, spki_sha256, action, actor, recorded_at)
    SELECT 'org', id, site_id, spki_sha256, ?, 'admin', ? FROM enrollment_review`)
  assert.equal(revoke.run(id).changes, 1)
  review(registry, 'approve')
  for (const action of ['pause', 'resume']) {
    change(registry, action)
    const before = registry.enrollmentHold(admin)
    for (const event of ['approve', 'invalidate', 'revoke']) {
      assert.throws(() => audit.run(event, new Date().toISOString()), blocked)
    }
    for (const sql of [
      'DELETE FROM enrollment_review',
      'INSERT OR REPLACE INTO enrollment_review SELECT * FROM enrollment_review',
      'DELETE FROM enrollment_review_audit',
      'UPDATE installation SET generation = generation + 1',
      "UPDATE assignment SET site = 'other'",
    ]) assert.throws(() => db.exec(sql), blocked, sql)
    assert.throws(() => revoke.run(id), blocked)
    assert.deepEqual(registry.enrollmentHold(admin), before)
    assert.equal(db.prepare('UPDATE installation SET sequence = sequence + 1').run().changes, 1)
  }

  const current = open()
  const { revision } = review(current, 'approve')
  const challenge = current.enrollmentProof(admin, id, { action: 'challenge', revision })
  const actor = db.prepare('SELECT actor_hash FROM enrollment_proof').get().actor_hash
  assert.throws(() => remove.run(id, actor), blocked)
  assert.throws(() => revoke.run(id), blocked)
  for (const sql of [
    'INSERT OR REPLACE INTO enrollment_proof SELECT * FROM enrollment_proof',
    'UPDATE enrollment_proof SET nonce = NULL',
    'INSERT INTO enrollment_proof_audit SELECT * FROM enrollment_proof_audit',
    'DELETE FROM enrollment_proof_audit',
  ]) assert.throws(() => db.exec(sql), blocked, sql)
  assert.deepEqual(current.enrollmentProof(admin, id), challenge)
  assert.equal(review(current, 'revoke').state, 'revoked')
})

test('late trial enablement fences legacy startup, disable, cleanup and consume writes', t => {
  const { db, open, issue } = fixture(t)
  const original = open()
  change(original, 'pause')
  const registry = open(true)
  const configure = db.prepare('INSERT OR REPLACE INTO enrollment_code_config VALUES (1, ?, ?)')
  assert.throws(() => configure.run('disabled', 'old'), blocked)
  change(registry, 'resume')
  const { revision } = review(registry, 'approve')
  issue(registry, registry.enrollmentProof(admin, id, { action: 'challenge', revision }))
  const before = registry.enrollmentHold(admin)
  for (const sql of [
    'UPDATE enrollment_code SET digest = NULL WHERE digest IS NOT NULL',
    "UPDATE enrollment_code SET digest = NULL WHERE id = 'planned' AND digest IS NOT NULL",
    'UPDATE enrollment_code SET digest = NULL, consumed_at = issued_at',
    'INSERT OR REPLACE INTO enrollment_code SELECT * FROM enrollment_code',
    'DELETE FROM enrollment_code',
    'INSERT OR REPLACE INTO enrollment_code_clock VALUES (1, 1)',
    'INSERT INTO enrollment_code_audit SELECT * FROM enrollment_code_audit',
    'DELETE FROM enrollment_code_status_audit',
    'DELETE FROM enrollment_proof',
  ]) assert.throws(() => db.exec(sql), blocked, sql)
  assert.throws(() => configure.run('disabled', 'old'), blocked)
  assert.deepEqual(registry.enrollmentHold(admin), before)
  assert.equal(open(true).enrollmentCodeStatus(admin, id).state, 'pending')
  assert.equal(open().enrollmentHold(admin).codes, 0)
})

test('current writer can issue and consume after a cycle with trial codes already enabled', t => {
  const { open, issue } = fixture(t)
  const registry = open(true)
  change(registry, 'pause')
  change(registry, 'resume')
  const { revision } = review(registry, 'approve')
  const check = issue(registry, registry.enrollmentProof(admin, id, { action: 'challenge', revision }))
  const current = open(true)
  assert.deepEqual(current.checkEnrollmentCode(check), { consumed: true })
  assert.equal(current.enrollmentCodeStatus(admin, id).state, 'consumed')
  assert.equal(review(current, 'revoke').state, 'revoked')
})

for (const loss of [
  'DROP TRIGGER enrollment_hold_writer_enrollment_proof_delete',
  'DROP TRIGGER enrollment_hold_writer_enrollment_code_update',
  'DROP TABLE enrollment_code',
]) {
  test(`writer protection fails closed on live reads and restart after ${loss}`, t => {
    const { db, open } = fixture(t)
    const registry = open(true)
    change(registry, 'pause')
    db.exec(loss)
    assert.throws(() => registry.enrollmentHold(admin), unavailable)
    assert.throws(() => open(true), unavailable)
  })
}

test('upgrade seals an existing resumed database once and rejects subsequent trigger loss', t => {
  const { db, open } = fixture(t)
  const original = open(true)
  change(original, 'pause')
  const resumed = change(original, 'resume')
  function removeGuards() {
    const triggers = db.prepare("SELECT name FROM sqlite_schema WHERE name GLOB 'enrollment_hold_writer_*'").all()
    assert.ok(triggers.length)
    for (const { name } of triggers) db.exec(`DROP TRIGGER ${name}`)
  }
  removeGuards()
  db.exec('DROP INDEX enrollment_hold_generation_v1; DROP INDEX enrollment_hold_codes_v1')
  const stale = db.prepare('DELETE FROM enrollment_review')
  const current = open(true)
  assert.equal(current.enrollmentHold(admin).revision, resumed.revision)
  assert.throws(() => stale.run(), blocked)
  removeGuards()
  assert.throws(() => current.enrollmentHold(admin), unavailable)
  assert.throws(() => open(true), unavailable)
})
