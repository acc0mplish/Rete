import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { approver, enrollmentFixture, operator, organization } from './enrollment-fleet-fixture.mjs'
import { assertCode, enrollmentRoutes } from './enrollment-fleet.mjs'
import { syntheticKey } from './installer-trust-fixture.mjs'
import { createManagedEnrollment } from './managed-enrollment.mjs'

const minute = 60_000
const firstReceipt = (registry, id) => registry.detail(
  operator, id, false, false, false, false, false, false, true,
).device.firstReceipt

test('100 individually signed packages reach 95 first receipts within 30 minutes', async t => {
  const start = Date.now()
  const deadline = start + 30 * minute
  const enrollment = enrollmentFixture(t, 100, { clock: start })
  const installation = enrollmentFixture(t, 0)
  const routes = enrollmentRoutes(t, enrollment)
  const issuer = syntheticKey()
  const codes = new Set()
  const desired = new Set()
  const trusted = new Map()
  const attempts = []
  const logs = ['log', 'info', 'warn', 'error', 'debug'].map(method => t.mock.method(console, method, () => {}))
  const enrollmentDb = new DatabaseSync(enrollment.db, { readOnly: true })
  const installationDb = new DatabaseSync(installation.db, { readOnly: true })
  t.after(() => {
    enrollmentDb.close()
    installationDb.close()
  })
  const readRow = installationDb.prepare(`
    SELECT o.id AS organizationId, a.id, a.site AS siteId, a.generation, i.fingerprint
    FROM assignment AS a JOIN installation AS i ON a.id = i.id AND a.generation = i.generation
    CROSS JOIN organization AS o WHERE a.id = ? AND i.active = 1
  `)
  let reports = installation.registry
  let checks = 0

  // This double only queues configuration requests. Trusted public lineage comes
  // from the separate policy fixture, and installed fields come from SQLite.
  function requestRegistration({ id }) {
    assert.equal(desired.has(id), false)
    desired.add(id)
  }
  function readRegistration(id) {
    const row = readRow.get(id)
    const policy = trusted.get(id)
    return row && { ...row, revision: policy.revision, spkiSha256: policy.spkiSha256 }
  }

  for (const [index, entry] of enrollment.entries.entries()) {
    t.mock.timers.setTime(start + Math.floor(index / 5) * minute)
    const { id, spkiSha256 } = entry.candidate
    const pending = enrollment.registry.enrollmentReview(approver, id)
    const approved = enrollment.registry.enrollmentReview(approver, id, {
      action: 'approve', revision: pending.revision, spkiSha256,
    })
    const { revision } = approved
    const { site, generation } = entry.device
    const policy = { id, organizationId: organization.id, siteId: site, generation, revision, spkiSha256,
      issuerSpki: issuer.spki, state: 'approved' }
    trusted.set(id, policy)
    const payload = ['rete-managed-bootstrap-v1', organization.id, site, id, generation, revision,
      spkiSha256, Date.now(), Date.now() + 40 * minute]
    const attempt = createManagedEnrollment({
      registry: enrollment.registry, operator, id,
      source: JSON.stringify([payload, issuer.sign(payload)]),
      deviceSpki: entry.check({}).publicKey,
      readTrust: deviceId => trusted.get(deviceId), signProof: entry.proof, signCheck: entry.check,
      async issue(...args) {
        const response = await routes.issue(...args)
        assert.equal(response.headers['Cache-Control'], 'no-store')
        assertCode(response.body, codes)
        assert.equal(Date.parse(response.body.issuedAt), Date.now())
        return response
      },
      async check(body) {
        checks++
        return routes.check(body)
      },
      requestRegistration, readRegistration, reportRegistry: () => reports, report: entry.report,
    })
    assert.deepEqual(await attempt.run(), { state: 'pending', reason: 'registration-unconfirmed', consumed: true })
    attempts.push({ id, attempt })
  }
  assert.equal(codes.size, 100)
  assert.equal(checks, 100)
  assert.equal(desired.size, 100)
  assert.equal(installationDb.prepare('SELECT count(*) AS n FROM installation').get().n, 0)
  const audit = enrollmentDb.prepare('SELECT id, result, recorded_at FROM enrollment_code_audit ORDER BY rowid').all()
  assert.equal(audit.length, 200)
  for (const [index, { id }] of attempts.entries()) {
    const time = new Date(start + Math.floor(index / 5) * minute).toISOString()
    assert.deepEqual(audit.slice(index * 2, index * 2 + 2).map(Object.values),
      [[id, 'issued', time], [id, 'consumed', time]])
  }

  const initial = enrollment.entries.slice(0, 95)
  reports = installation.open([], initial)
  const completed = []
  const followups = []
  for (const { id, attempt } of attempts) {
    const result = await attempt.reconcile()
    if (result.state === 'completed') {
      const receivedAt = Date.parse(result.firstReceipt.receivedAt)
      assert.ok(receivedAt >= start && receivedAt <= deadline)
      assert.deepEqual(result.firstReceipt, firstReceipt(reports, id))
      completed.push(id)
    } else {
      assert.deepEqual(result, { state: 'pending', reason: 'registration-unconfirmed', consumed: true })
      followups.push({ id, reason: result.reason, owner: operator.id, state: 'pending' })
    }
  }

  t.mock.timers.setTime(deadline)
  assert.deepEqual(completed, initial.map(({ asset }) => asset.id))
  assert.deepEqual(followups, enrollment.entries.slice(95).map(({ asset }) => ({
    id: asset.id, reason: 'registration-unconfirmed', owner: operator.id, state: 'pending',
  })))
  assert.equal(installationDb.prepare('SELECT count(*) AS n FROM first_receipt').get().n, 95)

  t.mock.timers.setTime(deadline + minute)
  reports = installation.open([], enrollment.entries)
  for (const [index, followup] of followups.entries()) {
    const { attempt } = attempts[index + 95]
    const result = await attempt.reconcile()
    assert.equal(result.state, 'completed')
    assert.equal(Date.parse(result.firstReceipt.receivedAt), deadline + minute)
    followup.state = 'resolved'
  }
  assert.equal(followups.filter(({ state }) => state === 'resolved').length, 5)
  assert.equal(installationDb.prepare('SELECT count(*) AS n FROM first_receipt').get().n, 100)
  assert.equal(checks, 100)
  assert.equal(logs.every(log => log.mock.callCount() === 0), true, 'Unexpected enrollment console output')
})
