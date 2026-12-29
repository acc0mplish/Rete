import assert from 'node:assert/strict'
import test from 'node:test'
import { approver, enrollmentFixture, operator } from './enrollment-fleet-fixture.mjs'
import { enrollmentRoutes } from './enrollment-fleet.mjs'
import { signedBootstrap, start, syntheticKey } from './installer-trust-fixture.mjs'
import { createManagedEnrollment } from './managed-enrollment.mjs'

test('managed attempt requires independently matching registration and accepts the recorded first report once', async t => {
  const enrollment = enrollmentFixture(t, 1, { clock: start })
  const installation = enrollmentFixture(t, 0)
  const [entry] = enrollment.entries
  const { registry } = enrollment
  const { id, spkiSha256 } = entry.candidate
  const pending = registry.enrollmentReview(approver, id)
  const approved = registry.enrollmentReview(approver, id, {
    action: 'approve', revision: pending.revision, spkiSha256,
  })
  const issuer = syntheticKey()
  const trust = { ...approved, generation: entry.device.generation, issuerSpki: issuer.spki }
  const { source } = signedBootstrap(trust, issuer)
  const routes = enrollmentRoutes(t, enrollment)
  const reportRegistry = installation.open([], [entry])
  let revision = pending.revision
  let registrations = 0
  const attempt = createManagedEnrollment({
    registry, operator, id, source, deviceSpki: entry.check({}).publicKey,
    readTrust: () => trust, signProof: entry.proof, signCheck: entry.check,
    ...routes,
    requestRegistration() {
      registrations++
      return { ...trust, fingerprint: entry.device.fingerprint }
    },
    readRegistration: () => ({ ...trust, revision, fingerprint: entry.device.fingerprint }),
    reportRegistry: () => reportRegistry, report: entry.report,
  })
  const receipt = () => reportRegistry.detail(operator, id, false, false, false, false, false, false, true)
    .device.firstReceipt
  const first = attempt.run()
  assert.equal(attempt.run(), first)
  assert.deepEqual(await first, { state: 'pending', reason: 'registration-unconfirmed', consumed: true })
  assert.equal(receipt(), null)
  revision = approved.revision
  const [completed, repeated] = await Promise.all([attempt.reconcile(), attempt.reconcile()])
  assert.deepEqual(completed, { state: 'completed', consumed: true,
    firstReceipt: { generation: 1, sequence: 1, receivedAt: new Date(start).toISOString() } })
  assert.deepEqual(repeated, completed)
  assert.deepEqual(receipt(), completed.firstReceipt)
  assert.equal(registrations, 1)
})
