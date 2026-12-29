import assert from 'node:assert/strict'
import test from 'node:test'
import { signedBootstrap } from './installer-trust-fixture.mjs'
import { offlineEnrollmentFixture } from './managed-enrollment-rollout.mjs'

const rejected = { state: 'rejected', reason: 'bootstrap-rejected', consumed: false }

test('valid organization signature cannot substitute organization, site, revision or device key', async t => {
  const f = offlineEnrollmentFixture(t)
  for (const change of [
    { organizationId: 'other-org' },
    { siteId: 'other-site' },
    { id: f.other.asset.id },
    { revision: 'a'.repeat(64) },
    { spkiSha256: f.other.candidate.spkiSha256 },
  ]) {
    const { source } = signedBootstrap({ ...f.trust, ...change }, f.issuer)
    assert.deepEqual(await f.attempt({ source }).run(), rejected)
  }

  const deviceSpki = f.other.check({}).publicKey
  assert.deepEqual(await f.attempt({ deviceSpki }).run(), rejected)
  const rotated = { ...f.trust, spkiSha256: f.other.candidate.spkiSha256 }
  f.setTrust(rotated)
  assert.deepEqual(await f.attempt({ deviceSpki }).run(), rejected)
  const { source } = signedBootstrap(rotated, f.issuer)
  assert.deepEqual(await f.attempt({ source, deviceSpki }).run(), {
    state: 'rejected', reason: 'approval-mismatch', consumed: false,
  })
  assert.deepEqual(f.audit(), [])
  assert.deepEqual(f.calls, { proof: 0, issue: 0, check: 0, registration: 0, report: 0 })
})

test('revoked registry approval denies registration even with an old approved policy record', async t => {
  const f = offlineEnrollmentFixture(t)
  assert.equal(f.revoke(), 'revoked')
  assert.deepEqual(await f.attempt().run(), {
    state: 'rejected', reason: 'approval-mismatch', consumed: false,
  })
  assert.deepEqual(f.audit(), [])
  assert.equal(f.installations(), 0)
  assert.equal(f.calls.registration, 0)
})

test('replacing the configured device key invalidates the old approval', async t => {
  const f = offlineEnrollmentFixture(t)
  const { registry, review } = f.rotateCandidate()
  assert.equal(review.state, 'pending')
  assert.equal(review.revision === f.trust.revision, false)
  assert.equal(review.spkiSha256 === f.other.candidate.spkiSha256, true)
  assert.deepEqual(await f.attempt({ registry }).run(), {
    state: 'rejected', reason: 'approval-mismatch', consumed: false,
  })
  assert.deepEqual(f.audit(), [])
  assert.deepEqual(f.calls, { proof: 0, issue: 0, check: 0, registration: 0, report: 0 })
})

test('generation turnover blocks first receipt after consumption', async t => {
  const f = offlineEnrollmentFixture(t)
  const attempt = f.attempt()
  const registrationPending = { state: 'pending', reason: 'registration-unconfirmed', consumed: true }
  assert.deepEqual(await attempt.run(), registrationPending)

  f.configureInstallation({ ...f.entry.device, generation: 2 })
  assert.equal(f.installations(), 1)
  assert.deepEqual(await attempt.reconcile(), registrationPending)
  f.setTrust({ ...f.trust, generation: 2 })
  assert.deepEqual(await attempt.reconcile(), { state: 'pending', reason: 'trust-unconfirmed', consumed: true })
  assert.equal(f.receipts(), 0)
  assert.deepEqual(f.calls, { proof: 1, issue: 1, check: 1, registration: 1, report: 0 })
})

test('active installation with mismatched approved key or revision cannot report', async t => {
  const f = offlineEnrollmentFixture(t)
  const attempt = f.attempt()
  const pending = { state: 'pending', reason: 'registration-unconfirmed', consumed: true }
  assert.deepEqual(await attempt.run(), pending)
  for (const change of [
    { spkiSha256: f.other.candidate.spkiSha256 },
    { revision: 'b'.repeat(64) },
  ]) {
    f.configureInstallation(f.entry.device, { ...f.trust, ...change })
    assert.equal(f.installations(), 1)
    assert.deepEqual(await attempt.reconcile(), pending)
  }
  assert.equal(f.receipts(), 0)
  assert.equal(f.calls.report, 0)
})
