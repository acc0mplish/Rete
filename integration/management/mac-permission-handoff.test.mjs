import assert from 'node:assert/strict'
import test from 'node:test'
import { createRegistry } from './registry.mjs'
import {
  composeMacPermissionReport, projectMacPermissionReport,
} from './mac-permission-report.mjs'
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
  const submit = report => assert.deepEqual(registry.report(device.fingerprint, report), { accepted: true })
  const detail = () => registry.detail(admin, device.id, false, false, false, false, true).device
  const transition = createMacPermissionTransition({ registry, admin, device })
  return { registry, body, submit, detail, transition }
}

test('native boolean prechecks use the existing composer and report shape', t => {
  const f = fixture(t)
  f.submit(composeMacPermissionReport(f.body(1), common, { screen: true, input: false }))
  const report = composeMacPermissionReport(f.body(2), common, { screen: false, input: true })
  assert.deepEqual(Object.keys(report).sort(), ['generation', 'id', 'os', 'preflight', 'sequence', 'version'])
  assert.deepEqual(report.preflight, { ...common, screen: 'unknown', input: 'granted' })
  f.submit(report)
  const { receivedAt, ...stored } = f.detail().preflight
  assert.equal(receivedAt, f.detail().lastReportAt)
  assert.deepEqual(stored, { ...common, screen: 'unknown', input: 'granted' })
  assert.deepEqual(
    composeMacPermissionReport(f.body(3), common, { screen: 'restart-required', input: true }).preflight,
    { ...common, screen: 'unknown', input: 'unknown' },
  )
})

test('explicit diagnostics hand all four statuses per permission into the registry', t => {
  const f = fixture(t)
  let sequence = 0
  for (const screen of statuses) {
    for (const input of statuses) {
      const report = composeMacPermissionStatusReport(f.body(++sequence), common, { screen, input })
      assert.deepEqual(Object.keys(report).sort(), ['generation', 'id', 'os', 'preflight', 'sequence', 'version'])
      f.submit(report)
      const { receivedAt, ...stored } = f.detail().preflight
      assert.equal(receivedAt, f.detail().lastReportAt)
      assert.deepEqual(stored, { ...common, screen, input })
      const projection = projectMacPermissionReport(f.detail())
      assert.equal(projection.screen.status, screen)
      assert.equal(projection.input.status, input)
    }
  }
})

test('mixed handoff normalizes booleans, rejects invalid statuses, and leaves use unverified', t => {
  const f = fixture(t)
  const report = composeMacPermissionStatusReport(f.body(1), common, {
    screen: true, input: 'restart-required',
  })
  assert.deepEqual(report.preflight, { ...common, screen: 'granted', input: 'restart-required' })
  assert.throws(
    () => composeMacPermissionStatusReport(f.body(1), common, { screen: 'maybe', input: 'granted' }),
    { status: 400, code: 'invalid-report' },
  )
  assert.throws(
    () => composeMacPermissionStatusReport(f.body(1), common, { screen: 'granted' }),
    { status: 400, code: 'invalid-report' },
  )
  const result = f.transition.submit(report)
  assert.equal(result.accepted, true)
  assert.deepEqual(result.state.diagnosis, { screen: 'granted', input: 'restart-required' })
  assert.deepEqual(result.state.availability, { viewing: true, input: false })
  assert.deepEqual(result.state.actualUse, { viewing: 'unverified', input: 'unverified' })
})
