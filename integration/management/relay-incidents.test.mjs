import assert from 'node:assert/strict'
import test from 'node:test'
import { admin, device, fixture, item, observation, start } from './tests/relay-alerts-fixture.mjs'
import { incident, incidentFixture, unavailable } from './tests/relay-incident-integrity.mjs'

test('relay incidents keep the single waiting device after 19 of 20 report normal', t => {
  const fleet = Array.from({ length: 20 }, (_, index) => device(index + 1))
  const other = device(21, 3, 'b')
  const f = incidentFixture(t, [...fleet, other])
  for (const target of fleet) f.report(target, 1, 'failed')
  f.report(other, 1, 'failed')
  f.expect([incident(3, { failed: 1 }), incident(20, { failed: 20 })])

  f.at(1)
  f.report(fleet[0], 2, 'failed')
  f.expect([incident(3, { failed: 1 }), incident(20, { failed: 20 }, 1)])
  assert.equal(f.pending().length, 21)

  for (const target of fleet.slice(1)) f.report(target, 2, 'ok')
  f.expect([incident(3, { failed: 1 }), incident(20, { failed: 1, confirming: 19 }, 1)])
  f.at(30_001)
  for (const target of fleet.slice(1)) f.report(target, 3, 'ok')
  f.expect([incident(3, { failed: 1 }), incident(20, { failed: 1 }, 1)])
  f.expectAlerts([item(3, 1), item(20, 1, start + 1)])
})

test('normal confirmation includes 30 seconds and keeps the first fast report', t => {
  const target = device(1)
  const f = incidentFixture(t)
  f.report(target, 1, 'failed')
  f.at(1)
  f.report(target, 2, 'ok')
  f.at(30_000)
  f.report(target, 3, 'ok')
  f.expect([incident(20, { confirming: 1 })])
  f.expectAlerts([])
  f.at(30_001)
  f.report(target, 4, 'ok')
  f.expect([])
})

for (const elapsed of [299_999, 300_000]) {
  test(`confirmation window at ${elapsed}ms from the first ok`, t => {
    const target = device(1)
    const f = incidentFixture(t)
    f.report(target, 1, 'failed')
    f.at(1)
    f.report(target, 2, 'ok')
    f.at(elapsed + 1)
    f.report(target, 3, 'ok')
    f.expect(elapsed === 300_000 ? [incident(20, { confirming: 1 })] : [])
    if (elapsed === 300_000) {
      f.at(elapsed + 30_001)
      f.report(target, 4, 'ok')
      f.expect([])
    }
  })
}

test('expiry and omission retain the incident and break normal continuity', t => {
  const target = device(1)
  const f = incidentFixture(t)
  f.report(target, 1, 'failed')
  f.at(299_999)
  f.expect([incident(20, { failed: 1 })])
  f.at(300_000)
  f.expect([incident(20, { unknown: 1 })])
  f.report(target, 2, 'ok')
  f.expect([incident(20, { confirming: 1 })])
  f.at(600_000)
  f.expect([incident(20, { unknown: 1 })])
  f.report(target, 3, 'ok')
  f.at(630_000)
  f.report(target, 4)
  f.expect([incident(20, { unknown: 1 })])
  f.report(target, 5, 'ok')
  f.expect([incident(20, { confirming: 1 })])
  f.at(660_000)
  f.report(target, 6, 'ok')
  f.expect([])
})

test('repeated failure updates its time and sequence gaps restart confirmation', t => {
  const target = device(1)
  const f = incidentFixture(t)
  f.report(target, 1, 'failed')
  f.at(1)
  f.report(target, 2, 'ok')
  f.at(2)
  f.report(target, 3, 'failed')
  f.expect([incident(20, { failed: 1 }, 2)])
  f.at(30_001)
  f.report(target, 4, 'ok')
  f.expect([incident(20, { confirming: 1 }, 2)])
  f.at(60_001)
  f.report(target, 6, 'ok')
  f.expect([incident(20, { confirming: 1 }, 2)])
  f.at(90_001)
  f.report(target, 7, 'ok')
  f.expect([])
})

test('suspension outranks collection outage', t => {
  const target = device(1)
  const f = incidentFixture(t)
  f.report(target, 1, 'failed')
  f.at(1)
  f.report(target, 2, 'ok')
  f.control(target, 'suspend')
  f.setOutage(1)
  f.expect([incident(20, { suspended: 1 })])
  assert.throws(() => f.report(target, 3, 'ok'), { status: 403 })
  f.control(target, 'resume')
  f.expect([incident(20, { outage: 1 })])
})

test('suspend and resume invalidate normal continuity without a new report', t => {
  const target = device(1)
  const f = incidentFixture(t)
  f.report(target, 1, 'failed')
  f.at(1)
  f.report(target, 2, 'ok')
  f.control(target, 'suspend')
  f.expect([incident(20, { suspended: 1 })])
  f.control(target, 'resume')
  f.expect([incident(20, { unknown: 1 })])
  f.at(30_001)
  f.report(target, 3, 'ok')
  f.expect([incident(20, { confirming: 1 })])
  f.at(60_001)
  f.report(target, 4, 'ok')
  f.expect([])
})

test('outage generation change invalidates confirmation even when currently inactive', t => {
  const target = device(1)
  const f = incidentFixture(t)
  f.report(target, 1, 'failed')
  f.at(1)
  f.report(target, 2, 'ok')
  f.setOutage(0)
  f.expect([incident(20, { unknown: 1 })])
  f.at(30_001)
  f.report(target, 3, 'ok')
  f.expect([incident(20, { confirming: 1 })])
})

test('restart preserves waiting and confirmation but removes old assignments', t => {
  const fleet = Array.from({ length: 6 }, (_, index) => device(index + 1))
  const [keep, , move, replace, change, release] = fleet
  const f = incidentFixture(t, fleet)
  for (const target of fleet) f.report(target, 1, 'failed')
  f.expect([incident(20, { failed: 6 })])
  f.at(1)
  f.report(keep, 2, 'ok')
  f.restart()
  f.expect([incident(20, { failed: 5, confirming: 1 })])

  const { relayPool: oldPool, ...unassigned } = release
  const next = [
    keep, { ...move, site: 'b' },
    { ...replace, generation: 2, fingerprint: device(30).fingerprint },
    { ...change, relayPool: 7 }, unassigned,
  ]
  const keptBinding = f.binding(keep)
  f.restart(next)
  f.expect([incident(20, { confirming: 1 })])
  assert.deepEqual(f.pending().map(row => row.binding), [keptBinding])
  f.at(30_001)
  f.report(keep, 3, 'ok')
  f.expect([])
})

test('a future waiting incident and a retrograde report are unavailable', t => {
  const target = device(1)
  const f = incidentFixture(t)
  f.report(target, 1, 'failed')
  f.at(30_001)
  f.report(target, 2, 'ok')
  const before = f.snapshot()
  f.at(30_000)
  assert.throws(() => f.report(target, 3, 'ok'), unavailable)
  assert.deepEqual(f.snapshot(), before)
  f.at(-1)
  assert.throws(() => f.read(admin), unavailable)
  assert.deepEqual(f.audits(), [])
  f.at(60_001)
  f.report(target, 3, 'ok')
  f.expect([])
})
