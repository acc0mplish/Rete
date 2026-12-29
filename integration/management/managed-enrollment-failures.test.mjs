import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { approver, enrollmentFixture, operator } from './enrollment-fleet-fixture.mjs'
import { enrollmentRoutes } from './enrollment-fleet.mjs'
import { signedBootstrap, start, syntheticKey } from './installer-trust-fixture.mjs'
import { createManagedEnrollment } from './managed-enrollment.mjs'

function fixture(t) {
  const fleet = enrollmentFixture(t, 1, { clock: start })
  const routes = enrollmentRoutes(t, fleet)
  const [entry] = fleet.entries
  const { id, spkiSha256 } = entry.candidate
  const { registry } = fleet
  const pending = registry.enrollmentReview(approver, id)
  const approved = registry.enrollmentReview(approver, id, {
    action: 'approve', revision: pending.revision, spkiSha256,
  })
  const issuer = syntheticKey()
  const trusted = { ...approved, generation: entry.device.generation, issuerSpki: issuer.spki }
  const { source } = signedBootstrap(trusted, issuer)
  const options = {
    registry, operator, id, source, deviceSpki: entry.check({}).publicKey,
    readTrust: () => trusted, signProof: entry.proof, signCheck: entry.check,
    issue: routes.issue, check: routes.check, report: entry.report,
    requestRegistration() { throw new Error('Synthetic registration failed') },
    readRegistration: () => null,
  }
  const db = new DatabaseSync(fleet.db, { readOnly: true })
  t.after(() => db.close())
  return {
    routes, options, approved, entry, trusted, fleet,
    audit: () => db.prepare('SELECT result FROM enrollment_code_audit ORDER BY rowid').all()
      .map(({ result }) => result),
  }
}

test('wrong device key and stale approved revision stop before proof and issuance', async t => {
  const f = fixture(t)
  const { options, entry } = f
  const wrongKey = createManagedEnrollment({ ...options, deviceSpki: syntheticKey().spki })
  assert.deepEqual(await wrongKey.run(), { state: 'rejected', reason: 'bootstrap-rejected', consumed: false })

  options.registry.enrollmentReview(approver, options.id, {
    action: 'revoke', revision: f.approved.revision, spkiSha256: entry.candidate.spkiSha256,
  })
  const stale = createManagedEnrollment(options)
  assert.deepEqual(await stale.run(), { state: 'rejected', reason: 'approval-mismatch', consumed: false })
  assert.deepEqual(f.audit(), [])
})

test('lost consumption response and failed activation reconcile without rechecking or trusting a writer result', async t => {
  const { options, routes, audit, entry, trusted, fleet } = fixture(t)
  const installation = enrollmentFixture(t, 0)
  let readFails = true
  let reports, sent, writes = 0, registrations = 0, reportsSent = 0
  const attempt = createManagedEnrollment({
    ...options,
    registry: {
      ...fleet.registry,
      enrollmentCodeStatus(...args) {
        if (readFails) throw new Error('Synthetic read unavailable')
        return fleet.registry.enrollmentCodeStatus(...args)
      },
    },
    async check(body) {
      writes++
      sent = body
      const response = await routes.check(body)
      assert.equal(response.status, 200)
      throw new Error('Synthetic check response lost')
    },
    requestRegistration() {
      registrations++
      throw new Error('Synthetic registration response lost')
    },
    readRegistration: () => reports && { ...trusted, fingerprint: entry.device.fingerprint },
    reportRegistry: () => ({
      detail: reports.detail,
      report(...args) {
        reportsSent++
        reports.report(...args)
        throw new Error('Synthetic first report response lost')
      },
    }),
  })
  assert.deepEqual(await attempt.run(), { state: 'pending', reason: 'consumption-unconfirmed', consumed: null })
  readFails = false
  assert.deepEqual(await attempt.reconcile(), { state: 'pending', reason: 'registration-unconfirmed', consumed: true })
  assert.deepEqual(audit(), ['issued', 'consumed'])
  assert.equal((await routes.check(sent)).status, 403)
  sent = undefined
  reports = installation.open([], [entry])
  const result = await attempt.reconcile()
  assert.deepEqual(result, { state: 'completed', consumed: true,
    firstReceipt: { generation: 1, sequence: 1, receivedAt: new Date(start).toISOString() } })
  assert.deepEqual(await attempt.reconcile(), result)
  assert.deepEqual(audit(), ['issued', 'consumed', 'failed'])
  assert.equal(writes, 1)
  assert.equal(registrations, 1)
  assert.equal(reportsSent, 1)
})

test('five checks share the egress allowance and the sixth stays unread', async t => {
  const { options, routes, audit } = fixture(t)
  let limited
  const attempt = createManagedEnrollment({
    ...options,
    async check(body) {
      const wrongKey = syntheticKey()
      const { organizationId, siteId, id, revision, code } = body
      const signature = wrongKey.sign(['rete-development-enrollment-code-v1', organizationId, siteId, id,
        revision, code])
      assert.equal((await routes.check({ ...body, publicKey: wrongKey.spki, signature })).status, 403)
      for (let index = 0; index < 4; index++) {
        assert.equal((await routes.check({ ...body, id: 'wrong-device' })).status, 403)
      }
      limited = await routes.check(body)
      return limited
    },
  })
  assert.deepEqual(await attempt.run(), { state: 'rejected', reason: 'rate-limited', consumed: false })
  assert.equal(limited.status, 429)
  assert.equal(limited.read, false)
  assert.equal(limited.headers['Retry-After'], '60')
  assert.deepEqual(audit(), ['issued', ...Array(5).fill('failed')])
})

test('code check at the exact ten-minute expiry is denied by the existing handler', async t => {
  const { options, routes, audit } = fixture(t)
  let dispatched = false
  const attempt = createManagedEnrollment({
    ...options,
    check(body) {
      dispatched = true
      t.mock.timers.tick(600_000)
      return routes.check(body)
    },
  })
  assert.deepEqual(await attempt.run(), { state: 'rejected', reason: 'check-denied', consumed: false })
  assert.equal(dispatched, true)
  assert.deepEqual(audit(), ['issued', 'failed'])
})
