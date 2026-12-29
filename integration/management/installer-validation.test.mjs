import assert from 'node:assert/strict'
import test from 'node:test'
import { approveAndProve, approver, enrollmentFixture, forbidden, operator } from './enrollment-fleet-fixture.mjs'
import { signedBootstrap, start, syntheticKey } from './installer-trust-fixture.mjs'
import { validateInstallerBootstrap } from './installer-trust.mjs'

function prepare(registry, entry, generation, issuer) {
  const { id } = entry.asset
  const proof = approveAndProve(registry, entry)
  const receipt = registry.issueEnrollmentCode(operator, id, proof)
  const check = entry.check(receipt)
  const review = registry.enrollmentReview(approver, id)
  const { source } = signedBootstrap({
    id: receipt.id, organizationId: receipt.organizationId, siteId: receipt.siteId,
    revision: receipt.revision, spkiSha256: entry.candidate.spkiSha256, generation,
  }, issuer)
  const trusted = { ...review, generation, issuerSpki: issuer.spki }
  const validated = validateInstallerBootstrap(source, trusted, check.publicKey)
  assert.deepEqual(validated, {
    id, organizationId: review.organizationId, siteId: entry.asset.site, generation,
    revision: proof.revision, spkiSha256: entry.candidate.spkiSha256, issuedAt: start, expiresAt: start + 600_000,
  })
  return { source, trusted, check, validated }
}

test('validated bootstrap uses the existing single-use check and separately configured first report', t => {
  const fleet = enrollmentFixture(t, 1, { clock: start })
  const [entry] = fleet.entries
  const { check, validated } = prepare(fleet.registry, entry, entry.device.generation, syntheticKey())
  assert.deepEqual(fleet.registry.checkEnrollmentCode(check), { consumed: true })
  const reopened = fleet.open([entry], [])
  assert.throws(() => reopened.checkEnrollmentCode(check), forbidden)
  assert.throws(() => reopened.report(entry.device.fingerprint, entry.report), forbidden)

  const registered = fleet.open([], [entry])
  const detail = () => registered.detail(operator, validated.id, false, false, false, false, false, false, true).device
  assert.deepEqual(detail().enrollment, {
    generation: validated.generation,
    events: [{ kind: 'registered', generation: validated.generation, siteId: validated.siteId,
      recordedAt: new Date(start).toISOString() }],
  })
  assert.equal(detail().firstReceipt, null)
  assert.throws(() => registered.report(entry.device.fingerprint, { ...entry.report, generation: 2 }), forbidden)
  assert.deepEqual(registered.report(entry.device.fingerprint, entry.report), { accepted: true })
  assert.equal(detail().firstReceipt.generation, validated.generation)
  assert.equal(detail().firstReceipt.sequence, 1)
})

test('revocation and re-enrollment invalidate the old bootstrap and outstanding code', t => {
  const fleet = enrollmentFixture(t, 1, { clock: start })
  const [oldEntry] = fleet.entries
  const issuer = syntheticKey()
  const old = prepare(fleet.registry, oldEntry, 1, issuer)
  const { id, revision, spkiSha256 } = old.validated
  const revoked = fleet.registry.enrollmentReview(approver, id, { action: 'revoke', revision, spkiSha256 })
  assert.equal(revoked.state, 'revoked')
  assert.equal(validateInstallerBootstrap(old.source, { ...old.trusted, ...revoked }, old.check.publicKey), null)
  assert.throws(() => fleet.registry.checkEnrollmentCode(old.check), forbidden)

  const [replacement] = enrollmentFixture(t, 1).entries
  const registry = fleet.open([replacement], [])
  const next = prepare(registry, replacement, 2, issuer)
  assert.notEqual(next.validated.revision, revision)
  assert.notEqual(next.validated.spkiSha256, spkiSha256)
  assert.equal(validateInstallerBootstrap(old.source, next.trusted, old.check.publicKey), null)
  assert.throws(() => registry.checkEnrollmentCode(old.check), forbidden)
  assert.deepEqual(registry.checkEnrollmentCode(next.check), { consumed: true })
  assert.throws(() => registry.checkEnrollmentCode(next.check), forbidden)
})
