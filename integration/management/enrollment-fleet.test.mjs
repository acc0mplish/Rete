import assert from 'node:assert/strict'
import { performance } from 'node:perf_hooks'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { approveAndProve, enrollmentFixture, forbidden, operator } from './enrollment-fleet-fixture.mjs'
import { assertCode, enrollmentRoutes, expectResponse } from './enrollment-fleet.mjs'

const minute = 60_000
const start = Date.UTC(2026, 0, 1)
const deadline = start + 30 * minute
const firstReceipt = (registry, id) => registry.detail(
  operator, id, false, false, false, false, false, false, true,
).device.firstReceipt

test('100 synthetic devices exercise development checks and separately configured first reports', async t => {
  const realStart = performance.now()
  const fleet = enrollmentFixture(t, 100, { clock: start })
  const routes = enrollmentRoutes(t, fleet)
  const codes = new Set()

  for (const [index, entry] of fleet.entries.entries()) {
    t.mock.timers.setTime(start + Math.floor(index / 5) * minute)
    const binding = approveAndProve(fleet.registry, entry)
    const issued = await routes.issue(entry.asset.id, binding)
    expectResponse(issued, 200)
    assertCode(issued.body, codes)
    const checked = await routes.check(entry.check(issued.body))
    expectResponse(checked, 200)
    assert.equal(checked.body?.consumed === true && Object.keys(checked.body).length === 1, true)
    assert.throws(() => fleet.registry.report(entry.device.fingerprint, entry.report), forbidden)
  }

  const db = new DatabaseSync(fleet.db, { readOnly: true })
  try {
    assert.equal(db.prepare("SELECT count(*) AS n FROM enrollment_code_audit WHERE result = 'consumed'").get().n, 100)
    assert.equal(db.prepare('SELECT count(*) AS n FROM installation').get().n, 0)
    assert.equal(db.prepare('SELECT count(*) AS n FROM first_receipt').get().n, 0)
  } finally {
    db.close()
  }

  // The development check cannot activate a device. Use the existing synthetic
  // registered-device configuration independently of all code responses.
  const registry = fleet.open([], fleet.entries)
  let withinDeadline = 0
  const followups = []
  for (const [index, entry] of fleet.entries.entries()) {
    const { device, report } = entry
    const detail = registry.detail(operator, device.id).device
    const [event] = detail.enrollment.events
    assert.equal(event.kind, 'registered')
    assert.equal(event.generation, report.generation)
    assert.equal(event.siteId, device.site)
    assert.ok(Date.parse(event.recordedAt) >= start && Date.parse(event.recordedAt) <= deadline)
    assert.equal(firstReceipt(registry, device.id), null)

    if (index < 95) {
      assert.deepEqual(registry.report(device.fingerprint, report), { accepted: true })
      const receipt = firstReceipt(registry, device.id)
      assert.equal(receipt?.generation, report.generation)
      assert.equal(receipt.sequence, 1)
      const received = Date.parse(receipt.receivedAt)
      assert.ok(received >= Date.parse(event.recordedAt) && received <= deadline)
      withinDeadline++
    } else {
      assert.throws(() => registry.report(device.fingerprint, { ...report, generation: 2 }), forbidden)
      followups.push({ entry, reason: 'generation-mismatch', owner: operator.id, retry: 'pending' })
    }
  }

  t.mock.timers.setTime(deadline)
  assert.equal(withinDeadline, 95)
  const awaiting = registry.onboarding(operator, new URLSearchParams({ stage: 'awaiting' }))
  assert.equal(awaiting.total, 5)
  assert.equal(followups.length, 5)
  const awaitingIds = new Set(awaiting.items.map(({ id }) => id))
  for (const { entry, reason, owner, retry } of followups) {
    assert.equal(awaitingIds.delete(entry.device.id), true, 'Follow-up must match a device awaiting its first report')
    assert.equal(firstReceipt(registry, entry.device.id), null)
    assert.equal(reason, 'generation-mismatch')
    assert.equal(owner, operator.id)
    assert.equal(retry, 'pending')
  }
  assert.equal(awaitingIds.size, 0)

  t.mock.timers.setTime(deadline + minute)
  for (const followup of followups) {
    const { device, report } = followup.entry
    assert.deepEqual(registry.report(device.fingerprint, report), { accepted: true })
    const receipt = firstReceipt(registry, device.id)
    assert.equal(receipt?.generation, report.generation)
    assert.equal(receipt.sequence, 1)
    assert.equal(Date.parse(receipt.receivedAt), deadline + minute)
    followup.retry = 'succeeded'
  }
  assert.equal(registry.onboarding(operator, new URLSearchParams({ stage: 'awaiting' })).total, 0)
  t.diagnostic(JSON.stringify({
    checked: codes.size, withinDeadline, pendingAtDeadline: followups.length,
    retried: followups.filter(({ retry }) => retry === 'succeeded').length,
    simulatedDeadlineMinutes: 30, simulatedTotalMinutes: 31,
    testRuntimeMs: Math.round(performance.now() - realStart),
  }))
})
