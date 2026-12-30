import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { approver, enrollmentFixture, operator, organization } from './enrollment-fleet-fixture.mjs'
import { enrollmentRoutes } from './enrollment-fleet.mjs'
import { signedBootstrap, start, syntheticKey } from './installer-trust-fixture.mjs'
import { createManagedEnrollment } from './managed-enrollment.mjs'
import { createManagedRegistration } from './managed-registration.mjs'
import { authorityChecks } from './managed-registration-authority.test.mjs'
import { createRegistrationAttempt, updateRegistrationFollowup } from './managed-registration-queue.mjs'
import { receiptChecks } from './managed-registration-receipt.test.mjs'
function registrationFixture(t, count) {
  const fleet = enrollmentFixture(t, count, { clock: start })
  const installation = enrollmentFixture(t, 0)
  const sql = new DatabaseSync(installation.db, { readOnly: true })
  t.after(() => sql.close())
  const active = sql.prepare(`
    SELECT o.id AS organizationId, a.id, a.site AS siteId, i.generation, i.fingerprint
    FROM assignment AS a JOIN installation AS i ON a.id = i.id AND a.generation = i.generation
    CROSS JOIN organization AS o WHERE a.id = ? AND i.active = 1
  `)
  const candidates = new Map()
  const configured = new Map()
  const routes = enrollmentRoutes(t, fleet)
  const issuer = syntheticKey()
  let reports = installation.registry
  const enrollment = fleet.registry
  let writes = 0, onRead
  function reopen(config = configured) {
    reports = installation.open([], [...config.values()])
  }
  function adapter(readBootstrap) {
    return createManagedRegistration({
      enrollmentRegistry: () => enrollment, operator,
      readBootstrap, readCandidate: id => candidates.get(id),
      applyDevice(device, binding) {
        const next = new Map(configured).set(device.id, { device, binding })
        reopen(next)
        configured.set(device.id, { device, binding })
        writes++
      },
      readInstallation(id) {
        onRead?.(id)
        const row = active.get(id)
        const binding = configured.get(id)?.binding
        return row && binding && { revision: binding.revision, spkiSha256: binding.spkiSha256, ...row }
      },
    })
  }

  function prepare(entry) {
    const { id, spkiSha256 } = entry.candidate
    const pending = enrollment.enrollmentReview(approver, id)
    const approved = enrollment.enrollmentReview(approver, id, {
      action: 'approve', revision: pending.revision, spkiSha256,
    })
    const independent = { id, spkiSha256, organizationId: organization.id, siteId: entry.device.site,
      revision: approved.revision, generation: entry.device.generation, device: { ...entry.device } }
    const trust = { ...approved, generation: entry.device.generation, issuerSpki: issuer.spki }
    const { payload } = signedBootstrap(trust, issuer)
    const issuedAt = Date.now()
    const expiresAt = issuedAt + 600_000
    payload[7] = issuedAt
    payload[8] = expiresAt
    const source = JSON.stringify([payload, issuer.sign(payload)])
    candidates.set(id, independent)
    return {
      independent,
      binding: { ...trust, issuedAt, expiresAt },
      options: {
        registry: enrollment, operator, id, source, deviceSpki: entry.check({}).publicKey,
        readTrust: () => trust, signProof: entry.proof, signCheck: entry.check, ...routes,
        ...adapter(() => ({ source, trust, deviceSpki: entry.check({}).publicKey })),
        reportRegistry: () => reports, report: entry.report,
      },
    }
  }

  return {
    onInstallationRead(callback) { onRead = callback },
    fleet, prepare, candidates, active: id => active.get(id), writes: () => writes,
    reopen,
    receipt: id => reports.detail(operator, id, false, false, false, false, false, false, true)
      .device.firstReceipt,
    enrollment: () => enrollment,
    receiptCount: () => sql.prepare('SELECT count(*) AS n FROM first_receipt').get().n,
  }
}
receiptChecks(registrationFixture)
authorityChecks(registrationFixture)
test('registration requires current consumption and independent device binding', async t => {
  const f = registrationFixture(t, 1)
  const [entry] = f.fleet.entries
  const { binding, independent, options } = f.prepare(entry)
  const { id } = binding
  assert.notEqual(independent.device.fingerprint, binding.spkiSha256)
  assert.equal(options.requestRegistration(binding), null)
  const attempt = createManagedEnrollment({ ...options, async check(body) {
    assert.equal(options.requestRegistration(binding), null)
    assert.equal(f.active(id), undefined)
    const response = await options.check(body)
    assert.equal(response.status, 200)
    throw new Error('Synthetic response lost after code consumption')
  }, requestRegistration(request) {
    for (const [field, value] of Object.entries({
      organizationId: 'other-org', siteId: 'other-site', revision: 'a'.repeat(64),
      generation: 2, spkiSha256: 'b'.repeat(64),
    })) {
      assert.equal(options.requestRegistration({ ...request, [field]: value }), null)
      f.candidates.set(id, { ...independent, [field]: value })
      assert.equal(options.requestRegistration(request), null)
      f.candidates.set(id, independent)
    }
    assert.equal(f.active(id), undefined)
    options.requestRegistration(request)
  } })
  const result = await attempt.run()
  assert.deepEqual(result, { state: 'completed', consumed: true,
    firstReceipt: { generation: 1, sequence: 1, receivedAt: new Date(start).toISOString() } })
  const status = f.enrollment().enrollmentCodeStatus(operator, id)
  assert.equal(status.state, 'consumed')
  assert.equal(status.revision, binding.revision)
  assert.equal(f.active(id).fingerprint, entry.device.fingerprint)
  assert.deepEqual(f.receipt(id), result.firstReceipt)
  assert.deepEqual(options.requestRegistration(binding), options.readRegistration(id))
  assert.deepEqual(await attempt.reconcile(), result)
  assert.equal(f.writes(), 1)
  assert.equal(f.receiptCount(), 1)
})

test('five missing installation bindings out of 100 get durable, owned follow-up and retry', async t => {
  const f = registrationFixture(t, 100)
  const delayed = new Set(['synthetic-065', 'synthetic-073', 'synthetic-081', 'synthetic-092', 'synthetic-100'])
  const followups = new Map()
  for (const [index, entry] of f.fleet.entries.entries()) {
    t.mock.timers.setTime(start + Math.floor(index / 5) * 60_000)
    const { binding, options } = f.prepare(entry)
    const { id } = binding
    const attempt = createRegistrationAttempt(delayed.has(id) ? { ...options, requestRegistration: () => null } : options)
    const result = await attempt.run()
    if (result.state === 'completed') {
      assert.deepEqual(f.receipt(id), result.firstReceipt)
      continue
    }
    assert.deepEqual(result, { state: 'pending', reason: 'registration-unconfirmed', consumed: true })
    assert.equal(f.active(id), undefined)
    const registry = f.enrollment()
    const { revision } = registry.enrollmentException(operator, id)
    const saved = updateRegistrationFollowup(registry, operator, id, revision, result)
    followups.set(id, { binding, saved, options, attempt })
  }
  assert.equal(f.receiptCount(), 95)
  assert.deepEqual(new Set(followups.keys()), delayed)
  f.reopen()
  for (const [id, { binding, saved, options, attempt }] of followups) {
    const registry = f.enrollment()
    const current = registry.enrollmentException(approver, id)
    assert.deepEqual([current.ownerId, current.reason, current.retry, current.revision],
      [operator.id, 'installation', 'ready', saved.revision])
    assert.ok(options.requestRegistration(binding))
    const result = await attempt.reconcile()
    assert.equal(result.state, 'completed')
    assert.deepEqual(result.firstReceipt, f.receipt(id))
    const cleared = updateRegistrationFollowup(registry, operator, id, saved.revision, result)
    assert.deepEqual([cleared.ownerId, cleared.reason, cleared.retry], [null, null, null])
  }
  assert.equal(f.writes(), 100)
  assert.equal(f.receiptCount(), 100)
})

test('direct retries cannot extend or shift the signed window after consumption', async t => {
  const f = registrationFixture(t, 1)
  const { options, binding } = f.prepare(f.fleet.entries[0])
  const result = await createManagedEnrollment({ ...options, requestRegistration: () => null }).run()
  assert.equal(result.consumed, true)
  const extended = { ...binding, expiresAt: binding.expiresAt + 60_000 }
  assert.equal(options.requestRegistration(extended), null)
  assert.equal(options.requestRegistration({ ...binding, issuedAt: binding.issuedAt - 1 }), null)
  t.mock.timers.setTime(binding.expiresAt + 1)
  assert.equal(options.requestRegistration(extended), null)
  assert.equal(f.writes(), 0)
})

test('pending and completed follow-up preserve unrelated and other-owned exceptions', t => {
  const f = registrationFixture(t, 4)
  const registry = f.enrollment()
  for (const [index, reason] of ['identity', 'network', 'approval', 'installation'].entries()) {
    const { id } = f.fleet.entries[index].candidate
    const actor = reason === 'installation' ? approver : operator
    const { revision } = registry.enrollmentException(actor, id)
    const saved = registry.enrollmentException(actor, id, { revision, reason, retry: 'blocked' })
    for (const result of [
      { state: 'pending', consumed: true, reason: 'registration-unconfirmed' },
      { state: 'completed', consumed: true, firstReceipt: { generation: 1, sequence: 1, receivedAt: new Date(start).toISOString() } },
    ]) {
      assert.equal(updateRegistrationFollowup(registry, operator, id, saved.revision, result), null)
      assert.deepEqual(registry.enrollmentException(actor, id), saved)
    }
  }
})
