import assert from 'node:assert/strict'
import { createHash, generateKeyPairSync, sign } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createRegistry } from './registry.mjs'

const organization = { id: 'org', label: 'Organization' }
const sites = [{ id: 's1', label: 'Site 1' }, { id: 's2', label: 'Site 2' }]
const admin = { id: 'admin-a', label: 'Admin A', role: 'admin', issuer: 'issuer', subject: 'a', sites: [] }
const otherAdmin = { ...admin, id: 'admin-b', subject: 'b' }
const asset = { id: 'plan-a', site: 's1', name: 'Planned A' }
const reporter = { id: 'reporter', name: 'Reporter', site: 's1', generation: 1, fingerprint: 'f'.repeat(64) }
const staleReview = { status: 409, code: 'stale-review' }

function fixture(t) {
  t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 0, 1) })
  const directory = mkdtempSync(join(tmpdir(), 'rete-enrollment-hold-'))
  const db = join(directory, 'fleet.sqlite')
  const registries = []
  t.after(() => {
    for (const registry of registries.reverse()) registry.close()
    rmSync(directory, { recursive: true, force: true })
  })
  const { publicKey, privateKey } = generateKeyPairSync('ed25519')
  const spki = publicKey.export({ format: 'der', type: 'spki' })
  const spkiSha256 = createHash('sha256').update(spki).digest('hex')
  function open(overrides = {}) {
    const registry = createRegistry({
      db,
      organization,
      sites,
      members: [admin, otherAdmin],
      devices: [reporter],
      plannedAssets: [asset],
      enrollmentCandidates: [{ id: asset.id, spkiSha256 }],
      developmentEnrollmentCodes: true,
      ...overrides,
    })
    registries.push(registry)
    return registry
  }
  function approve(registry, member = admin) {
    const { revision } = registry.enrollmentReview(member, asset.id)
    return registry.enrollmentReview(member, asset.id, { action: 'approve', revision, spkiSha256 })
  }
  function issueCode(registry, revision, member = admin) {
    const challenge = registry.enrollmentProof(member, asset.id, { action: 'challenge', revision })
    const { id, organizationId, siteId, nonce, expiresAt } = challenge
    const signature = sign(null, Buffer.from(JSON.stringify([
      'rete-enrollment-proof-v1', organizationId, siteId, id, revision, nonce, expiresAt,
    ]), 'utf8'), privateKey).toString('base64url')
    const { verifiedAt } = registry.enrollmentProof(member, id, {
      action: 'verify', revision, nonce, publicKey: spki.toString('base64url'), signature,
    })
    return registry.issueEnrollmentCode(member, asset.id, { revision, verifiedAt })
  }
  return { open, approve, issueCode }
}

test('positive pause/resume reports impact, clears approvals proofs codes, and fences revisions', t => {
  const f = fixture(t)
  const registry = f.open()
  assert.equal(typeof registry.enrollmentHold, 'function')
  const approved = f.approve(registry)
  f.issueCode(registry, approved.revision)

  const preview = registry.enrollmentHold(admin)
  assert.match(preview.revision, /^[0-9a-f]{64}$/)
  assert.match(preview.scopeRevision, /^[0-9a-f]{64}$/)
  assert.deepEqual(
    { paused: preview.paused, sequence: preview.sequence, approved: preview.approved,
      proofs: preview.proofs, codes: preview.codes, changedAt: preview.changedAt },
    { paused: false, sequence: 0, approved: 1, proofs: 1, codes: 1, changedAt: null },
  )

  const paused = registry.changeEnrollmentHold(admin, { action: 'pause', revision: preview.revision })
  assert.equal(paused.scopeRevision, preview.scopeRevision)
  assert.equal(paused.paused, true)
  assert.equal(paused.sequence, 1)
  assert.equal(paused.approved, 0)
  assert.equal(paused.proofs, 0)
  assert.equal(paused.codes, 0)
  assert.notEqual(paused.revision, preview.revision)
  assert.equal(new Date(paused.changedAt).toISOString(), paused.changedAt)
  assert.deepEqual(registry.enrollmentHold(admin), paused)
  assert.throws(() => registry.changeEnrollmentHold(admin, { action: 'pause', revision: paused.revision }),
    staleReview)

  const resumed = registry.changeEnrollmentHold(admin, { action: 'resume', revision: paused.revision })
  assert.equal(resumed.paused, false)
  assert.equal(resumed.sequence, 2)
  assert.equal(resumed.approved, 0)
  assert.equal(resumed.proofs, 0)
  assert.equal(resumed.codes, 0)
  assert.notEqual(resumed.revision, paused.revision)
  assert.equal(new Date(resumed.changedAt).toISOString(), resumed.changedAt)
  assert.throws(() => registry.changeEnrollmentHold(admin, { action: 'pause', revision: preview.revision }),
    staleReview)
  assert.throws(() => registry.changeEnrollmentHold(admin, { action: 'resume', revision: paused.revision }),
    staleReview)
})

test('same candidate count with replaced SPKI rejects the old pause preview revision', t => {
  const f = fixture(t)
  const preview = f.open().enrollmentHold(admin)
  const registry = f.open({ enrollmentCandidates: [{ id: asset.id, spkiSha256: 'b'.repeat(64) }] })
  const current = registry.enrollmentHold(admin)
  assert.notEqual(current.revision, preview.revision)
  assert.deepEqual(
    { approved: current.approved, proofs: current.proofs, codes: current.codes },
    { approved: preview.approved, proofs: preview.proofs, codes: preview.codes },
  )
  assert.throws(() => registry.changeEnrollmentHold(admin, { action: 'pause', revision: preview.revision }),
    staleReview)
  assert.equal(registry.changeEnrollmentHold(admin, { action: 'pause', revision: current.revision }).paused, true)
})

test('same installed binding count with a new generation rejects the old pause preview revision', t => {
  const f = fixture(t)
  const preview = f.open().enrollmentHold(admin)
  const registry = f.open({ devices: [{ ...reporter, generation: 2, fingerprint: 'e'.repeat(64) }] })
  const current = registry.enrollmentHold(admin)
  assert.notEqual(current.revision, preview.revision)
  assert.deepEqual(
    { approved: current.approved, proofs: current.proofs, codes: current.codes },
    { approved: preview.approved, proofs: preview.proofs, codes: preview.codes },
  )
  assert.throws(() => registry.changeEnrollmentHold(admin, { action: 'pause', revision: preview.revision }),
    staleReview)
  assert.equal(registry.changeEnrollmentHold(admin, { action: 'pause', revision: current.revision }).paused, true)
})

test('unrelated valid mTLS reporter report does not invalidate the pause preview', t => {
  const f = fixture(t)
  const registry = f.open()
  const preview = registry.enrollmentHold(admin)
  assert.deepEqual(registry.report(reporter.fingerprint, {
    id: reporter.id, generation: reporter.generation, sequence: 1, os: 'linux', version: '1.0.0',
  }), { accepted: true })
  const current = registry.enrollmentHold(admin)
  assert.equal(current.revision, preview.revision)
  const paused = registry.changeEnrollmentHold(admin, { action: 'pause', revision: preview.revision })
  assert.equal(paused.paused, true)
})

test('independent same-revision requests from two current admins have one winner', t => {
  const f = fixture(t)
  const first = f.open()
  const second = f.open()
  // Revisions may be actor-specific, so each current admin uses its own preview revision.
  const revisions = [
    first.enrollmentHold(admin).revision,
    second.enrollmentHold(otherAdmin).revision,
  ]
  assert.match(revisions[0], /^[0-9a-f]{64}$/)
  assert.match(revisions[1], /^[0-9a-f]{64}$/)
  const winner = first.changeEnrollmentHold(admin, { action: 'pause', revision: revisions[0] })
  assert.equal(winner.paused, true)
  assert.equal(winner.sequence, 1)
  assert.throws(() => second.changeEnrollmentHold(otherAdmin, {
    action: 'pause', revision: revisions[1],
  }), staleReview)
  const latest = f.open().enrollmentHold(otherAdmin)
  assert.equal(latest.paused, true)
  assert.equal(latest.sequence, 1)
})
