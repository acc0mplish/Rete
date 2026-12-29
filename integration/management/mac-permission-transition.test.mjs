import assert from 'node:assert/strict'
import test from 'node:test'
import { createRegistry } from './registry.mjs'
import {
  composeMacPermissionStatusReport, createMacPermissionTransition,
} from './mac-permission-transition.mjs'

const admin = { id: 'admin', role: 'admin', label: 'Admin', issuer: 'issuer', subject: 'a', sites: [] }
const device = { id: 'mac1', name: 'Test Mac', site: 'lab', generation: 2, fingerprint: 'a'.repeat(64) }
const common = { arch: 'arm64', space: 'enough', requiredMiB: 128 }
const statuses = ['granted', 'denied', 'restart-required', 'unknown']

function fixture(t) {
  const registry = createRegistry({
    db: ':memory:', devices: [device], members: [admin],
    organization: { id: 'org', label: 'Test' }, sites: [{ id: 'lab', label: 'Lab' }],
  })
  t.after(() => registry.close())
  const body = sequence => ({ id: device.id, generation: device.generation, sequence, version: '1.0.0' })
  const report = (sequence, screen, input) =>
    composeMacPermissionStatusReport(body(sequence), common, { screen, input })
  const transition = createMacPermissionTransition({ registry, admin, device })
  return { registry, body, report, transition }
}

test('a simultaneous report from another path cannot grant either permission', t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 11, 30) })
  const { registry, transition, report } = fixture(t)
  const first = transition.submit(report(1, 'denied', 'denied'))
  assert.equal(first.accepted, true)
  registry.report(device.fingerprint, report(2, 'granted', 'granted'))
  const state = transition.state()
  assert.equal(state.confirmed.sequence, 1)
  assert.equal(state.confirmed.receivedAt, registry.detail(admin, device.id).device.lastReportAt)
  assert.deepEqual(state.diagnosis, { screen: 'granted', input: 'granted' })
  assert.deepEqual(state.availability, { viewing: false, input: false })
  const fresh = transition.submit(report(3, 'granted', 'denied'))
  assert.equal(fresh.accepted, true)
  assert.deepEqual(fresh.state.availability, { viewing: true, input: false })
})

test('matching sequence and time cannot transfer availability to another scope', t => {
  const { registry, report } = fixture(t)
  let overrides = {}
  const scoped = {
    report: (...args) => registry.report(...args),
    detail: (...args) => ({ device: { ...registry.detail(...args).device, ...overrides } }),
  }
  const gate = createMacPermissionTransition({ registry: scoped, admin, device })
  const first = gate.submit(report(1, 'granted', 'granted'))
  assert.deepEqual(first.state.availability, { viewing: true, input: true })
  for (overrides of [{ id: 'mac2' }, { site: { id: 'other' } }, { enrollment: { generation: 3 } }]) {
    assert.deepEqual(gate.state().availability, { viewing: false, input: false })
  }
})

test('each permission status independently gates viewing and input availability', t => {
  const f = fixture(t)
  const initial = f.transition.state()
  assert.deepEqual(initial.diagnosis, { screen: 'unknown', input: 'unknown' })
  assert.deepEqual(initial.availability, { viewing: false, input: false })
  assert.equal(initial.awaitingReport, true)
  assert.equal(initial.confirmed, null)

  let sequence = 0
  for (const screen of statuses) {
    for (const input of statuses) {
      const result = f.transition.submit(f.report(++sequence, screen, input))
      assert.equal(result.accepted, true)
      assert.equal(result.state.awaitingReport, false)
      assert.deepEqual(result.state.confirmed.sequence, sequence)
      assert.deepEqual(result.state.diagnosis, { screen, input })
      assert.deepEqual(result.state.availability, {
        viewing: screen === 'granted',
        input: input === 'granted',
      })
      assert.deepEqual(result.state.actualUse, { viewing: 'unverified', input: 'unverified' })
    }
  }
})

test('revocation and restoration update availability through the registry projection', t => {
  const f = fixture(t)
  let result = f.transition.submit(f.report(1, 'granted', 'granted'))
  assert.deepEqual(result.state.availability, { viewing: true, input: true })
  assert.deepEqual(result.state.changes, { screen: 'incomparable', input: 'incomparable' })
  result = f.transition.submit(f.report(2, 'denied', 'restart-required'))
  assert.deepEqual(result.state.availability, { viewing: false, input: false })
  assert.deepEqual(result.state.changes, { screen: 'revoked', input: 'changed' })
  result = f.transition.submit(f.report(3, 'granted', 'granted'))
  assert.deepEqual(result.state.availability, { viewing: true, input: true })
  assert.deepEqual(result.state.changes, { screen: 'recovered', input: 'recovered' })
  assert.deepEqual(result.state.actualUse, { viewing: 'unverified', input: 'unverified' })
})

test('duplicate, reverse-order, stale-generation, and invalid reports do not change state', t => {
  const f = fixture(t)
  assert.equal(f.transition.submit(f.report(1, 'granted', 'granted')).accepted, true)
  const accepted = f.transition.submit(f.report(2, 'granted', 'denied'))
  assert.equal(accepted.accepted, true)
  assert.deepEqual(accepted.state.availability, { viewing: true, input: false })

  const duplicate = f.transition.submit(f.report(2, 'denied', 'denied'))
  assert.equal(duplicate.accepted, false)
  assert.equal(duplicate.reason, 'duplicate-report')
  assert.deepEqual(duplicate.state.diagnosis, { screen: 'granted', input: 'denied' })
  assert.deepEqual(duplicate.state.availability, { viewing: true, input: false })
  assert.equal(duplicate.state.confirmed.sequence, 2)

  const reverse = f.transition.submit(f.report(1, 'denied', 'denied'))
  assert.equal(reverse.reason, 'out-of-order-report')
  assert.equal(reverse.state.confirmed.sequence, 2)

  const stale = f.transition.submit({
    ...f.body(3), os: 'macos', preflight: { ...common, screen: 'denied', input: 'denied' },
    generation: device.generation - 1,
  })
  assert.equal(stale.reason, 'stale-generation')
  assert.equal(stale.state.confirmed.sequence, 2)

  const invalid = f.transition.submit({ ...f.body(3) })
  assert.equal(invalid.reason, 'invalid-report')
  assert.deepEqual(invalid.state.availability, { viewing: true, input: false })

  const fresh = f.transition.submit(f.report(3, 'denied', 'granted'))
  assert.equal(fresh.accepted, true)
  assert.deepEqual(fresh.state.availability, { viewing: false, input: true })
  assert.equal(fresh.state.confirmed.sequence, 3)
})

test('a report without preflight confirms nothing and supplies no availability', t => {
  const f = fixture(t)
  const result = f.transition.submit({ ...f.body(1), os: 'macos' })
  assert.equal(result.accepted, true)
  assert.equal(result.state.awaitingReport, false)
  assert.deepEqual(result.state.diagnosis, { screen: 'unknown', input: 'unknown' })
  assert.deepEqual(result.state.availability, { viewing: false, input: false })
  assert.deepEqual(result.state.actualUse, { viewing: 'unverified', input: 'unverified' })
  const next = f.transition.submit(f.report(2, 'granted', 'granted'))
  assert.deepEqual(next.state.diagnosis, { screen: 'granted', input: 'granted' })
  assert.deepEqual(next.state.availability, { viewing: true, input: true })
})
