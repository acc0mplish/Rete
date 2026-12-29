import assert from 'node:assert/strict'
import test from 'node:test'
import { validateInstallerBootstrap } from './installer-trust.mjs'
import { signedBootstrap, start, syntheticKey } from './installer-trust-fixture.mjs'
import { offlineEnrollmentFixture } from './managed-enrollment-rollout.mjs'

const pendingRegistration = { state: 'pending', reason: 'registration-unconfirmed', consumed: true }
const rejectedBootstrap = { state: 'rejected', reason: 'bootstrap-rejected', consumed: false }

test('first-install bootstrap carries public fields only and enrollment waits for local registration', async t => {
  const f = offlineEnrollmentFixture(t)
  const { source, deviceSpki } = f.options
  const { organizationId, siteId, id, generation, revision, spkiSha256 } = f.trust
  const envelope = JSON.parse(source)
  assert.equal(envelope.length, 2)
  assert.equal(JSON.stringify(envelope[0]) === JSON.stringify([
    'rete-managed-bootstrap-v1', organizationId, siteId, id, generation, revision, spkiSha256,
    start, start + 600_000,
  ]), true, 'Expected only public bootstrap fields')
  assert.equal(/^[A-Za-z0-9_-]{86}$/.test(envelope[1]), true, 'Expected an Ed25519 signature')
  assert.equal(Boolean(validateInstallerBootstrap(source, f.trust, deviceSpki)), true)

  const attempt = f.attempt()
  assert.deepEqual(await attempt.run(), pendingRegistration)
  assert.equal(f.codeAbsentFromPackage(), true, 'Package contained enrollment material or issuance failed')
  assert.deepEqual(f.audit(), ['issued', 'consumed'])
  assert.equal(f.installations(), 0)
  assert.equal(f.receipts(), 0)
  assert.equal(f.calls.report, 0)

  f.configureInstallation()
  assert.deepEqual(await attempt.reconcile(), {
    state: 'completed', consumed: true,
    firstReceipt: { generation, sequence: 1, receivedAt: new Date(start).toISOString() },
  })
  assert.equal(f.installations(), 1)
  assert.equal(f.receipts(), 1)
  assert.equal(await f.replay(), 403)
  assert.deepEqual(f.audit(), ['issued', 'consumed', 'failed'])
  assert.deepEqual(f.calls, { proof: 1, issue: 1, check: 1, registration: 1, report: 1 })
  assert.equal(f.silent(), true)
})

test('issuer rotation denies old and self-supplied trust until package is signed by the new pin', async t => {
  const f = offlineEnrollmentFixture(t)
  const next = syntheticKey()
  const { payload } = signedBootstrap(f.trust, f.issuer)
  const replacement = signedBootstrap(f.trust, next).source
  assert.deepEqual(await f.attempt({ source: replacement }).run(), rejectedBootstrap)
  assert.deepEqual(await f.attempt({
    source: JSON.stringify([payload, next.sign(payload), { issuerSpki: next.spki }]),
  }).run(), rejectedBootstrap)
  f.setTrust({ ...f.trust, issuerSpki: next.spki })
  assert.deepEqual(await f.attempt().run(), rejectedBootstrap)
  assert.deepEqual(f.audit(), [])
  assert.equal(f.calls.proof, 0)
  assert.deepEqual(await f.attempt({ source: replacement }).run(), pendingRegistration)
})

test('bootstrap expires at its exact boundary and an unavailable pin fails closed', async t => {
  const f = offlineEnrollmentFixture(t)
  t.mock.timers.setTime(start + 599_999)
  assert.equal(Boolean(validateInstallerBootstrap(f.options.source, f.trust, f.options.deviceSpki)), true)
  t.mock.timers.tick(1)
  assert.deepEqual(await f.attempt().run(), rejectedBootstrap)
  t.mock.timers.setTime(start)
  f.setTrust(null)
  assert.deepEqual(await f.attempt().run(), rejectedBootstrap)
  assert.deepEqual(f.audit(), [])
  assert.equal(f.calls.registration, 0)
})

test('lost issuance response never triggers a second issuance or a code check', async t => {
  const f = offlineEnrollmentFixture(t)
  f.loseIssuanceResponse()
  const attempt = f.attempt()
  assert.deepEqual(await attempt.run(), { state: 'pending', reason: 'issuance-unconfirmed', consumed: false })
  assert.deepEqual(await attempt.run(), { state: 'pending', reason: 'issuance-unconfirmed', consumed: false })
  assert.deepEqual(await attempt.reconcile(), { state: 'pending', reason: 'consumption-unconfirmed', consumed: false })
  assert.deepEqual(f.audit(), ['issued'])
  assert.deepEqual(f.calls, { proof: 1, issue: 1, check: 0, registration: 0, report: 0 })
})

test('lost consumption response is resolved from registry without checking again', async t => {
  const f = offlineEnrollmentFixture(t)
  f.loseCheckResponse()
  const attempt = f.attempt()
  assert.deepEqual(await attempt.run(), pendingRegistration)
  assert.deepEqual(await attempt.reconcile(), pendingRegistration)
  assert.deepEqual(f.audit(), ['issued', 'consumed'])
  assert.deepEqual(f.calls, { proof: 1, issue: 1, check: 1, registration: 1, report: 0 })
})

test('one-time code is denied at its expiry by the existing check handler', async t => {
  const f = offlineEnrollmentFixture(t)
  const attempt = f.attempt({
    check(body) {
      t.mock.timers.tick(600_000)
      return f.options.check(body)
    },
  })
  assert.deepEqual(await attempt.run(), { state: 'rejected', reason: 'check-denied', consumed: false })
  assert.deepEqual(f.audit(), ['issued', 'failed'])
  assert.deepEqual(f.calls, { proof: 1, issue: 1, check: 1, registration: 0, report: 0 })
  assert.equal(f.silent(), true)
})
