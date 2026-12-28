import assert from 'node:assert/strict'
import { createHash, generateKeyPairSync, sign } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { createRegistry } from './registry.mjs'

const organization = { id: 'synthetic-org', label: 'Synthetic organization' }
const admin = { id: 'a', label: 'Admin', role: 'admin', issuer: 'synthetic', subject: 'admin', sites: [] }
const other = { ...admin, id: 'b', subject: 'other' }
const viewer = { ...admin, id: 'v', role: 'viewer', subject: 'viewer' }
const missing = { status: 404, code: 'not-found' }
const unavailable = { status: 503, code: 'unavailable' }
const auditTable = 'enrollment_code_status_audit'

function fixture(t, enabled = true, count = 2) {
  t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 0, 1) })
  const directory = mkdtempSync(join(tmpdir(), 'rete-code-summary-'))
  const path = join(directory, 'fleet.sqlite')
  const db = new DatabaseSync(path)
  const registries = []
  t.after(() => {
    for (const registry of registries) registry.close()
    db.close()
    rmSync(directory, { recursive: true, force: true })
  })
  const sites = ['north', 'south'].map(id => ({ id, label: id }))
  const assets = Array.from({ length: count }, (_, index) => {
    const id = 'candidate-' + index
    const { publicKey, privateKey } = generateKeyPairSync('ed25519')
    const spki = publicKey.export({ format: 'der', type: 'spki' })
    return {
      id, site: sites[index % sites.length].id, name: id, spkiSha256: createHash('sha256').update(spki).digest('hex'),
      publicKey: spki.toString('base64url'),
      signature: fields => sign(null, Buffer.from(JSON.stringify(fields)), privateKey).toString('base64url'),
    }
  })
  function open(overrides = {}) {
    const registry = createRegistry({
      db: path, organization, sites, members: [admin, other, viewer], devices: [],
      plannedAssets: assets.map(({ id, site, name }) => ({ id, site, name })),
      enrollmentCandidates: assets.map(({ id, spkiSha256 }) => ({ id, spkiSha256 })),
      ...(enabled ? { developmentEnrollmentCodes: true } : {}),
      ...overrides,
    })
    registries.push(registry)
    return registry
  }
  const registry = open()
  function review(asset, action = 'approve', member = other) {
    const { revision } = registry.enrollmentReview(member, asset.id)
    return registry.enrollmentReview(member, asset.id, { action, revision, spkiSha256: asset.spkiSha256 })
  }
  function prove(asset, revision, member = admin) {
    const { id, organizationId, siteId, nonce, expiresAt } = registry.enrollmentProof(member, asset.id, {
      action: 'challenge', revision,
    })
    const { verifiedAt } = registry.enrollmentProof(member, id, {
      action: 'verify', revision, nonce, publicKey: asset.publicKey,
      signature: asset.signature(['rete-enrollment-proof-v1', organizationId, siteId, id, revision, nonce, expiresAt]),
    })
    return { revision, verifiedAt }
  }
  function issue(asset, revision, member = admin) {
    return registry.issueEnrollmentCode(member, asset.id, prove(asset, revision, member))
  }
  function consume(asset, receipt) {
    const { id, organizationId, siteId, revision, code } = receipt
    assert.deepEqual(registry.checkEnrollmentCode({
      id, organizationId, siteId, revision, code, publicKey: asset.publicKey,
      signature: asset.signature(['rete-development-enrollment-code-v1', organizationId, siteId, id, revision, code]),
    }), { consumed: true })
  }
  const summary = (targets = assets, member = admin) => registry.enrollmentCodeSummary(member, targets.map(({ id }) => id))
  function expectSummary(targets, states, member = admin) {
    const asOf = new Date().toISOString()
    assert.deepEqual(summary(targets, member), {
      scopeRevision: registry.me(member).scopeRevision,
      organizationId: organization.id,
      asOf,
      items: targets.map(({ id, site }, index) => ({ id, siteId: site, state: states[index] })),
    })
  }
  const audit = () => db.prepare('SELECT * FROM ' + auditTable + ' ORDER BY rowid').all()
  const evidence = () => ['enrollment_code', 'enrollment_code_clock', 'enrollment_code_audit', 'enrollment_proof']
    .map(table => db.prepare('SELECT * FROM ' + table + ' ORDER BY rowid').all())
  return { db, registry, open, assets, review, prove, issue, consume, summary, expectSummary, audit, evidence }
}

test('summary preserves order, scopes status to the caller, and audits exactly one row per candidate', t => {
  const { db, registry, assets, review, prove, issue, consume, expectSummary, audit, evidence } = fixture(t)
  const [first, second] = assets
  const { revision } = review(first)
  const otherRevision = review(second).revision
  assert.equal(registry.me(admin).enrollmentCodeSummarySupported, true)
  assert.equal(registry.me(viewer).enrollmentCodeSummarySupported, undefined)

  issue(second, otherRevision, other)
  expectSummary([second, first], ['unavailable', 'unavailable'])
  prove(second, otherRevision)
  prove(first, revision)
  expectSummary([second, first], ['none', 'none'])
  t.mock.timers.tick(1)
  const receipt = issue(first, revision)
  expectSummary([first, second], ['unavailable', 'pending'], other)
  const before = evidence()
  const priorAudit = audit()
  expectSummary([second, first], ['none', 'pending'])
  assert.deepEqual(evidence(), before)
  const { actor_hash } = db.prepare('SELECT actor_hash FROM enrollment_code WHERE id = ?').get(first.id)
  assert.deepEqual(audit().slice(0, priorAudit.length), priorAudit)
  assert.deepEqual(audit().slice(priorAudit.length).map(row => ({ ...row })), [second, first].map(asset => ({
    organization_id: organization.id, site_id: asset.site, id: asset.id, actor_hash,
    recorded_at: new Date().toISOString(),
  })))
  consume(first, receipt)
  expectSummary([first], ['consumed'])
  assert.equal(prove(first, revision).verifiedAt, receipt.verifiedAt)
  expectSummary([first], ['unavailable'])
})

test('summary distinguishes inactive and exact expiry and rejects clock rollback atomically', t => {
  const { db, assets, review, issue, expectSummary, summary, audit, evidence } = fixture(t)
  const [first, second] = assets
  const receipt = issue(first, review(first).revision)
  issue(second, review(second).revision)
  db.prepare('UPDATE enrollment_code SET digest = NULL WHERE id = ?').run(second.id)
  t.mock.timers.setTime(Date.parse(receipt.expiresAt) - 1)
  expectSummary(assets, ['pending', 'inactive'])
  t.mock.timers.tick(1)
  expectSummary(assets, ['elapsed', 'elapsed'])
  const before = [audit(), evidence()]
  t.mock.timers.setTime(Date.parse(receipt.expiresAt) - 1)
  assert.throws(() => summary(), unavailable)
  assert.deepEqual([audit(), evidence()], before)
})

test('summary enforces membership, administrator role and the 1–20 candidate boundary', t => {
  const { registry, assets, review, summary, expectSummary, audit } = fixture(t, true, 21)
  for (const asset of assets) review(asset)
  assert.throws(() => summary([assets[0]], null), { status: 401 })
  assert.throws(() => summary([assets[0]], { ...admin, subject: 'unconfigured' }), { status: 403 })
  assert.throws(() => summary([assets[0]], { ...viewer, role: 'admin' }), { status: 403, code: 'forbidden' })
  for (const ids of [[], assets.map(({ id }) => id), [assets[0].id, assets[0].id], ['../bad']]) {
    assert.throws(() => registry.enrollmentCodeSummary(admin, ids), { status: 400, code: 'invalid-enrollment-code' })
  }
  assert.deepEqual(audit(), [])
  expectSummary(assets.slice(0, 20).reverse(), Array(20).fill('unavailable'))
  assert.equal(audit().length, 20)
})

test('summary is disabled by default and a stale registry cannot read after configuration changes', t => {
  const { registry, open, assets, review, summary, audit } = fixture(t, false)
  review(assets[0])
  assert.equal(registry.me(admin).enrollmentCodeSummarySupported, undefined)
  assert.throws(() => summary([assets[0]]), missing)
  const enabled = open({ developmentEnrollmentCodes: true })
  assert.equal(enabled.me(admin).enrollmentCodeSummarySupported, true)
  open({ developmentEnrollmentCodes: false })
  assert.throws(() => enabled.enrollmentCodeSummary(admin, [assets[0].id]), missing)
  assert.deepEqual(audit(), [])
})

for (const [field, replacement] of Object.entries({
  site_id: 'north', name: 'Renamed', spki_sha256: 'a'.repeat(64), binding: 'b'.repeat(64),
})) {
  test('summary returns whole-request 404 for current candidate mismatch: ' + field, t => {
    const { db, assets, review, issue, summary, audit, evidence } = fixture(t)
    for (const asset of assets) issue(asset, review(asset).revision)
    db.prepare('UPDATE enrollment_review SET ' + field + ' = ? WHERE id = ?').run(replacement, assets[1].id)
    const before = evidence()
    assert.throws(() => summary(), missing)
    assert.deepEqual(audit(), [])
    assert.deepEqual(evidence(), before)
  })
}

test('summary rejects missing, unapproved and revoked candidates for the whole request', t => {
  const { db, assets, review, summary, audit } = fixture(t)
  const [first, second] = assets
  review(first)
  assert.throws(() => summary([first, { id: 'unknown' }]), missing)
  assert.throws(() => summary(), missing)
  review(second)
  review(second, 'revoke')
  assert.throws(() => summary(), missing)
  db.prepare('DELETE FROM enrollment_review WHERE id = ?').run(second.id)
  assert.throws(() => summary(), missing)
  assert.deepEqual(audit(), [])
})

test('summary returns 503 without partial audit for corrupt code evidence', t => {
  const { db, assets, review, issue, summary, audit, evidence } = fixture(t)
  for (const asset of assets) issue(asset, review(asset).revision)
  db.prepare('UPDATE enrollment_code SET expires_at = expires_at + 1 WHERE id = ?').run(assets[1].id)
  const before = evidence()
  assert.throws(() => summary(), unavailable)
  assert.deepEqual(audit(), [])
  assert.deepEqual(evidence(), before)
})

for (const [name, timing, mutation] of [
  ['abort', 'BEFORE', "SELECT RAISE(ABORT, 'synthetic audit failure')"],
  ['ignore', 'BEFORE', 'SELECT RAISE(IGNORE)'],
  ['delete', 'AFTER', 'DELETE FROM enrollment_code_status_audit WHERE rowid = NEW.rowid'],
  ['insert', 'AFTER', 'INSERT INTO enrollment_code_status_audit VALUES (NEW.organization_id, NEW.site_id, NEW.id, NEW.actor_hash, NEW.recorded_at)'],
  ...['organization_id', 'site_id', 'id', 'actor_hash', 'recorded_at'].map(field =>
    ['rewrite ' + field, 'AFTER', "UPDATE enrollment_code_status_audit SET " + field +
      " = 'synthetic-wrong' WHERE rowid = NEW.rowid"]),
  ['net-zero write', 'AFTER', 'INSERT INTO synthetic_side_effect VALUES (1); DELETE FROM synthetic_side_effect WHERE id = 1'],
]) {
  test('summary rolls back a multi-row read on audit trigger: ' + name, t => {
    const { db, assets, review, issue, summary, expectSummary, audit, evidence } = fixture(t)
    for (const asset of assets) issue(asset, review(asset).revision)
    expectSummary([assets[0]], ['pending'])
    const before = [audit(), evidence()]
    db.exec(`
      CREATE TABLE synthetic_side_effect (id INTEGER PRIMARY KEY);
      CREATE TRIGGER synthetic_audit_fault ${timing} INSERT ON enrollment_code_status_audit
      WHEN NEW.id = 'candidate-1'
      BEGIN ${mutation}; END;
    `)
    assert.throws(() => summary(), unavailable)
    assert.deepEqual([audit(), evidence()], before)
    db.exec('DROP TRIGGER synthetic_audit_fault')
    expectSummary(assets, ['pending', 'pending'])
    assert.equal(audit().length, before[0].length + assets.length)
  })
}
