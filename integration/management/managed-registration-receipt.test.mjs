import assert from 'node:assert/strict'
import test from 'node:test'
import { operator } from './enrollment-fleet-fixture.mjs'
import { createRegistrationAttempt, updateRegistrationFollowup } from './managed-registration-queue.mjs'

export function receiptChecks(registrationFixture) {
  test('a first report during the final installation read prevents stale follow-up', async t => {
    const f = registrationFixture(t, 1)
    const { options, independent } = f.prepare(f.fleet.entries[0])
    let offline = true
    const attempt = createRegistrationAttempt({ ...options, reportRegistry() {
      if (offline) throw new Error('offline')
      return options.reportRegistry()
    } })
    const pending = await attempt.run()
    assert.equal(pending.reason, 'first-report-unconfirmed')
    offline = false
    const { registry, id, report } = options
    const before = registry.enrollmentException(operator, id)
    let reads = 0
    f.onInstallationRead(() => {
      if (++reads === 2) options.reportRegistry().report(independent.device.fingerprint, report)
    })
    assert.equal(updateRegistrationFollowup(registry, operator, id, before.revision, pending), null)
    assert.equal(reads, 2)
    assert.equal(f.receiptCount(), 1)
    assert.deepEqual(registry.enrollmentException(operator, id), before)
    assert.equal((await attempt.reconcile()).state, 'completed')
  })

  test('an independent first report invalidates pending evidence before reconciliation', async t => {
    const f = registrationFixture(t, 1)
    const { options, independent } = f.prepare(f.fleet.entries[0])
    let offline = true
    const attempt = createRegistrationAttempt({ ...options, reportRegistry() {
      if (offline) throw new Error('offline')
      return options.reportRegistry()
    } })
    const pending = await attempt.run()
    assert.equal(pending.reason, 'first-report-unconfirmed')
    offline = false
    const { registry, id, report } = options
    const before = registry.enrollmentException(operator, id)
    options.reportRegistry().report(independent.device.fingerprint, report)
    assert.equal(f.receiptCount(), 1)
    assert.equal(updateRegistrationFollowup(registry, operator, id, before.revision, pending), null)
    assert.deepEqual(registry.enrollmentException(operator, id), before)
    assert.equal((await attempt.reconcile()).state, 'completed')
  })

  test('clearing requires the original device, live registration and independent persisted receipt', async t => {
    const f = registrationFixture(t, 2)
    const [a, b] = f.fleet.entries.map(f.prepare)
    const registry = f.enrollment()
    const first = await createRegistrationAttempt(a.options).run()
    let override
    const second = await createRegistrationAttempt({
      ...b.options, reportRegistry: () => override ?? b.options.reportRegistry(),
    }).run()
    assert.equal(first.state, 'completed')
    assert.equal(second.state, 'completed')
    assert.deepEqual(first.firstReceipt, second.firstReceipt)
    assert.equal(f.receiptCount(), 2)
    const { id } = b.binding
    const saved = registry.enrollmentException(operator, id, {
      revision: registry.enrollmentException(operator, id).revision, reason: 'installation', retry: 'ready',
    })
    const clear = result => updateRegistrationFollowup(registry, operator, id, saved.revision, result)
    assert.equal(clear(first), null)
    assert.equal(clear({ ...second }), null)
    const device = b.options.reportRegistry().detail(operator, id, false, false, false, false, false, false, true).device
    for (const changes of [
      { firstReceipt: null }, { id: a.binding.id },
      { firstReceipt: { ...device.firstReceipt, generation: 2 } },
      { firstReceipt: { ...device.firstReceipt, sequence: 2 } },
    ]) {
      override = { detail: () => ({ device: { ...device, ...changes } }) }
      assert.equal(clear(second), null)
    }
    override = undefined
    f.candidates.delete(id)
    assert.equal(clear(second), null)
    f.candidates.set(id, { ...b.independent, revision: 'f'.repeat(64) })
    assert.equal(clear(second), null)
    f.candidates.set(id, b.independent)
    assert.deepEqual(registry.enrollmentException(operator, id), saved)
    assert.equal(clear(second).reason, null)
  })
}
