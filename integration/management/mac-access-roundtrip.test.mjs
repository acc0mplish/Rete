import assert from 'node:assert/strict'
import test from 'node:test'
import { composeMacPermissionReport } from './mac-permission-report.mjs'
import { composeMacPermissionStatusReport } from './mac-permission-transition.mjs'
import { reportDelayMs } from './registry/report-recovery.mjs'
import { common, macAccessRegistry, readNativeChecks } from './tests/mac-access-roundtrip.mjs'

function assertDecision(result, screen, input) {
  assert.equal(result.accepted, true)
  assert.deepEqual(result.state.diagnosis, { screen, input })
  assert.deepEqual(result.state.availability, { viewing: screen === 'granted', input: input === 'granted' })
  assert.deepEqual(result.state.actualUse, { viewing: 'unverified', input: 'unverified' })
}

const nativeFixture = process.env.RETE_MAC_ACCESS_FIXTURE
test('Rust preflight decisions round-trip through the current registry', {
  skip: nativeFixture === undefined && 'set RETE_MAC_ACCESS_FIXTURE to the Rust export',
}, t => {
  const { body, transition } = macAccessRegistry(t)
  for (const [index, check] of readNativeChecks(nativeFixture).entries()) {
    const report = composeMacPermissionReport(body(index + 1), common, check)
    assertDecision(transition.submit(report), check.screen ? 'granted' : 'unknown', check.input ? 'granted' : 'unknown')
  }
})

test('every pair of explicit diagnoses gates viewing and input independently', t => {
  const { body, transition } = macAccessRegistry(t)
  const statuses = ['granted', 'denied', 'unknown', 'restart-required']
  let sequence = 0
  for (const screen of statuses) {
    for (const input of statuses) {
      const report = composeMacPermissionStatusReport(body(++sequence), common, { screen, input })
      assertDecision(transition.submit(report), screen, input)
    }
  }
})

test('rechecks reject invalid evidence and superseded or expired grants lose availability', t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-01-01T00:00:00Z') })
  const { body, submit, transition } = macAccessRegistry(t)
  const granted = sequence => composeMacPermissionReport(body(sequence), common, { screen: true, input: true })
  const unavailable = { viewing: false, input: false }
  const grant = granted(2)
  assertDecision(transition.submit(grant), 'granted', 'granted')
  assert.equal(transition.submit(grant).reason, 'duplicate-report')
  assert.equal(transition.submit(granted(1)).reason, 'out-of-order-report')
  assert.equal(transition.submit({ ...granted(3), generation: grant.generation + 1 }).reason, 'stale-generation')
  const rejected = transition.submit({ ...granted(3), preflight: { ...grant.preflight, input: true } })
  assert.equal(rejected.accepted, false)
  assert.equal(rejected.reason, 'registry-rejected')
  assert.equal(rejected.state.confirmed.sequence, 2)

  t.mock.timers.tick(1000)
  const missing = composeMacPermissionReport(body(3), common, undefined)
  assertDecision(transition.submit(missing), 'unknown', 'unknown')
  assertDecision(transition.submit(granted(4)), 'granted', 'granted')
  assert.deepEqual(submit(granted(5)), { accepted: true })
  assert.deepEqual(transition.state().availability, unavailable)
  assertDecision(transition.submit(granted(6)), 'granted', 'granted')
  t.mock.timers.tick(reportDelayMs + 1)
  assert.deepEqual(transition.state().availability, unavailable)
})
