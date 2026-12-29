import assert from 'node:assert/strict'
import { createHash, generateKeyPairSync, sign } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { createRegistry } from './registry.mjs'

const admin = { id: 'admin', role: 'admin', label: 'Admin', issuer: 'fixture', subject: 'a', sites: [] }
const viewer = { ...admin, id: 'viewer', role: 'viewer', subject: 'v', sites: ['site'] }
const asset = { id: 'planned', site: 'site', name: 'Planned device' }
const emptyCounts = { approved: 0, proofs: 0, codes: 0 }
const activeCounts = { approved: 1, proofs: 1, codes: 1 }

function fixture(t) {
  t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 0, 1) })
  const dir = mkdtempSync(join(tmpdir(), 'rete-hold-history-'))
  const path = join(dir, 'fleet.sqlite')
  const db = new DatabaseSync(path)
  const handles = new Set()
  t.after(() => {
    for (const registry of handles) registry.close()
    db.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const keys = generateKeyPairSync('ed25519')
  const spki = keys.publicKey.export({ format: 'der', type: 'spki' })
  const spkiSha256 = createHash('sha256').update(spki).digest('hex')

  function open(member = admin) {
    const registry = createRegistry({
      db: path, devices: [], members: member.id === viewer.id ? [viewer] : [member, viewer],
      organization: { id: 'org', label: 'Organization' },
      sites: [{ id: asset.site, label: 'Site' }],
      plannedAssets: [asset], enrollmentCandidates: [{ id: asset.id, spkiSha256 }],
      developmentEnrollmentCodes: true,
    })
    handles.add(registry)
    return registry
  }

  function close(registry) {
    registry.close()
    handles.delete(registry)
  }

  function issue(registry) {
    const review = registry.enrollmentReview(admin, asset.id)
    const approved = registry.enrollmentReview(admin, asset.id, {
      action: 'approve', revision: review.revision, spkiSha256,
    })
    assert.equal(approved.state, 'approved')
    const { id, organizationId, siteId, revision, nonce, expiresAt } =
      registry.enrollmentProof(admin, asset.id, { action: 'challenge', revision: approved.revision })
    const message = ['rete-enrollment-proof-v1', organizationId, siteId, id, revision, nonce, expiresAt]
    const verified = registry.enrollmentProof(admin, asset.id, {
      action: 'verify', revision, nonce, publicKey: spki.toString('base64url'),
      signature: sign(null, Buffer.from(JSON.stringify(message)), keys.privateKey).toString('base64url'),
    })
    assert.equal(verified.state, 'verified')
    const receipt = registry.issueEnrollmentCode(admin, asset.id, {
      revision: verified.revision, verifiedAt: verified.verifiedAt,
    })
    assert.match(receipt.code, /^[0-9a-f]{32}$/)
  }

  return { db, open, close, issue }
}

function transition(t, registry, sequence, counts = emptyCounts) {
  t.mock.timers.tick(1)
  const changedAt = new Date().toISOString()
  const action = sequence % 2 === 1 ? 'pause' : 'resume'
  const before = registry.enrollmentHold(admin)
  assert.deepEqual({ approved: before.approved, proofs: before.proofs, codes: before.codes }, counts)
  const after = registry.changeEnrollmentHold(admin, { action, revision: before.revision })
  assert.equal(after.sequence, sequence)
  assert.equal(after.paused, action === 'pause')
  assert.equal(after.changedAt, changedAt)
  return { sequence, action, changedAt, ...counts }
}

function expectHistory(registry, sequence, events) {
  const { scopeRevision } = registry.me(admin)
  assert.match(scopeRevision, /^[0-9a-f]{64}$/)
  assert.deepEqual(registry.enrollmentHoldHistory(admin), { scopeRevision, sequence, events })
}

test('hold history projects exact pre-change counts and caps the newest-first window across restart', t => {
  const { open, close, issue } = fixture(t)
  const registry = open()
  expectHistory(registry, 0, [])
  const events = []
  for (let sequence = 1; sequence <= 22; sequence++) {
    if (sequence === 3) issue(registry)
    events.unshift(transition(t, registry, sequence, sequence === 3 ? activeCounts : emptyCounts))
    expectHistory(registry, sequence, events.slice(0, 20))
  }
  close(registry)
  expectHistory(open(), 22, events.slice(0, 20))
})

test('hold history requires a currently configured administrator', t => {
  const { open } = fixture(t)
  const registry = open()
  const event = transition(t, registry, 1)
  expectHistory(registry, 1, [event])
  assert.throws(() => registry.enrollmentHoldHistory(), { status: 401, code: 'unauthenticated' })
  assert.throws(() => registry.enrollmentHoldHistory({ ...viewer, role: 'admin' }),
    { status: 403, code: 'forbidden' })
  const demoted = { ...admin, role: 'viewer', sites: viewer.sites }
  const current = open(demoted)
  assert.throws(() => current.enrollmentHoldHistory(admin), { status: 403, code: 'forbidden' })
  assert.throws(() => registry.enrollmentHoldHistory(admin), { status: 403, code: 'forbidden' })
})

for (const [label, sql] of [
  ['missing', 'DELETE FROM enrollment_hold_audit WHERE sequence = 1'],
  ['tampered', 'UPDATE enrollment_hold_audit SET proofs = proofs + 1 WHERE sequence = 1'],
]) {
  test(`hold history rejects a ${label} event outside the returned window`, t => {
    const { db, open } = fixture(t)
    const registry = open()
    const events = []
    for (let sequence = 1; sequence <= 21; sequence++) {
      events.unshift(transition(t, registry, sequence))
    }
    expectHistory(registry, 21, events.slice(0, 20))
    assert.equal(db.prepare(sql).run().changes, 1)
    assert.throws(() => registry.enrollmentHoldHistory(admin), { status: 503, code: 'unavailable' })
  })
}
