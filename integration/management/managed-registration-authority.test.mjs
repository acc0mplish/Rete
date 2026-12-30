import assert from 'node:assert/strict'
import test from 'node:test'
import { approver, operator } from './enrollment-fleet-fixture.mjs'
import { createRegistrationAttempt, updateRegistrationFollowup } from './managed-registration-queue.mjs'

export function authorityChecks(registrationFixture) {
  for (const path of ['existing', 'after apply', 'completion', 'pending', 'clear']) {
    test(`revocation inside installation read rejects ${path}`, async t => {
      const f = registrationFixture(t, 1)
      const { binding, options } = f.prepare(f.fleet.entries[0])
      const { id, revision, spkiSha256 } = binding
      const registry = f.enrollment()
      const pending = path === 'after apply' || path === 'pending'
      const result = await createRegistrationAttempt(pending ? { ...options, requestRegistration: () => null } : options).run()
      assert.equal(result.state, pending ? 'pending' : 'completed')
      const initial = registry.enrollmentException(operator, id)
      const before = path === 'clear' ? registry.enrollmentException(operator, id, {
        revision: initial.revision, reason: 'installation', retry: 'ready',
      }) : initial
      let revoked
      f.onInstallationRead(() => {
        if (path === 'after apply' && !f.writes()) return
        f.onInstallationRead(undefined)
        revoked = registry.enrollmentReview(approver, id, { action: 'revoke', revision, spkiSha256 })
      })
      if (path === 'completion') assert.equal(options.readRegistration(id), null)
      else if (path === 'clear' || path === 'pending') {
        assert.equal(updateRegistrationFollowup(registry, operator, id, before.revision, result), null)
      } else assert.equal(options.requestRegistration(binding), null)
      assert.equal(revoked.state, 'revoked')
      assert.equal(f.writes(), path === 'pending' ? 0 : 1)
      assert.equal(options.readRegistration(id), null)
    })
  }

  test('pending proof binds the consumed attempt even for simultaneous devices of one operator', async t => {
    const f = registrationFixture(t, 2)
    const [a, b] = f.fleet.entries.map(f.prepare)
    const registry = f.enrollment()
    const pending = entry => createRegistrationAttempt({ ...entry.options, requestRegistration: () => null })
    const attempt = pending(a)
    const first = await attempt.run()
    assert.deepEqual(first, { state: 'pending', reason: 'registration-unconfirmed', consumed: true })
    const state = id => registry.enrollmentException(operator, id)
    const update = (id, result) => updateRegistrationFollowup(registry, operator, id, state(id).revision, result)
    const { id } = a.binding
    const other = b.binding.id
    const untouched = state(other)
    assert.equal(update(other, first), null)
    assert.deepEqual(state(other), untouched)
    const second = await pending(b).run()
    assert.deepEqual(second, first)
    assert.equal(registry.enrollmentCodeStatus(operator, id).consumedAt,
      registry.enrollmentCodeStatus(operator, other).consumedAt)
    assert.equal(update(other, first), null)
    assert.equal(update(id, second), null)
    assert.equal(update(id, { ...first }), null)
    first.reason = 'first-report-unconfirmed'
    assert.equal(update(id, first), null)
    first.reason = 'registration-unconfirmed'
    const candidate = a.independent
    for (const replacement of [
      undefined, b.independent, { ...candidate, revision: 'e'.repeat(64) },
      { ...candidate, generation: 2, device: { ...candidate.device, generation: 2 } },
      { ...candidate, device: { ...candidate.device, fingerprint: b.independent.device.fingerprint } },
    ]) {
      f.candidates.set(id, replacement)
      assert.equal(update(id, first), null)
    }
    f.candidates.set(id, candidate)
    assert.equal(state(id).reason, null)
    assert.deepEqual(state(other), untouched)
    assert.equal(update(id, first).retry, 'ready')
    assert.ok(a.options.requestRegistration(a.binding))
    const completed = await attempt.reconcile()
    assert.equal(completed.state, 'completed')
    assert.equal(update(id, completed).reason, null)
    assert.equal(update(id, first), null)
    assert.equal(update(other, second).reason, 'installation')
  })

  for (const boundary of ['expiry', 'rollback', 'before issue', 'generation', 'issuer']) {
    test(`installation callback invalidates registration at ${boundary}`, async t => {
      const f = registrationFixture(t, 1)
      const { options, binding, independent } = f.prepare(f.fleet.entries[0])
      const attempt = createRegistrationAttempt({ ...options, requestRegistration: () => null })
      const pending = await attempt.run()
      assert.equal(pending.consumed, true)
      t.mock.timers.setTime(binding.issuedAt + 100)
      f.onInstallationRead(() => {
        if (boundary === 'expiry') t.mock.timers.setTime(binding.expiresAt)
        if (boundary === 'rollback') t.mock.timers.setTime(binding.issuedAt + 50)
        if (boundary === 'before issue') t.mock.timers.setTime(binding.issuedAt - 1)
        if (boundary === 'issuer') options.readTrust().issuerSpki = ''
        if (boundary === 'generation') {
          independent.generation++
          independent.device.generation++
        }
      })
      assert.equal(options.requestRegistration(binding), null)
      assert.equal(f.writes(), 0)
      assert.equal(f.active(binding.id), undefined)
    })
  }

  test('withdrawal inside the installation lookup prevents the config write', async t => {
    const f = registrationFixture(t, 1)
    const { options, binding } = f.prepare(f.fleet.entries[0])
    const { id, revision, spkiSha256 } = binding
    let revoked
    f.onInstallationRead(() => {
      f.onInstallationRead(undefined)
      revoked = f.enrollment().enrollmentReview(approver, id, { action: 'revoke', revision, spkiSha256 })
    })
    await createRegistrationAttempt(options).run()
    assert.equal(revoked.state, 'revoked')
    assert.equal(f.writes(), 0)
    assert.equal(f.active(id), undefined)
  })

  test('the installation callback cannot replace the receipt during completion', async t => {
    const f = registrationFixture(t, 1)
    const { options, binding: { id } } = f.prepare(f.fleet.entries[0])
    const completed = await createRegistrationAttempt(options).run()
    assert.equal(completed.state, 'completed')
    const registry = f.enrollment()
    const saved = registry.enrollmentException(operator, id, {
      revision: registry.enrollmentException(operator, id).revision, reason: 'installation', retry: 'ready',
    })
    f.onInstallationRead(() => { completed.firstReceipt.sequence++ })
    assert.equal(updateRegistrationFollowup(registry, operator, id, saved.revision, completed), null)
    assert.deepEqual(registry.enrollmentException(operator, id), saved)
  })

  test('a real first-report delay accepts only its original pending proof', async t => {
    const f = registrationFixture(t, 1)
    const { options, binding } = f.prepare(f.fleet.entries[0])
    let offline = true
    const attempt = createRegistrationAttempt({ ...options, reportRegistry() {
      if (offline) throw new Error('offline')
      return options.reportRegistry()
    } })
    const result = await attempt.run()
    assert.equal(result.reason, 'first-report-unconfirmed')
    const { id } = binding
    const registry = f.enrollment()
    const { revision } = registry.enrollmentException(operator, id)
    const update = value => updateRegistrationFollowup(registry, operator, id, revision, value)
    assert.equal(update(result), null)
    offline = false
    assert.equal(update({ ...result }), null)
    const saved = update(result)
    assert.equal(saved.retry, 'ready')
    const completed = await attempt.reconcile()
    assert.equal(completed.state, 'completed')
    assert.equal(updateRegistrationFollowup(registry, operator, id, saved.revision, completed).reason, null)
  })
}
