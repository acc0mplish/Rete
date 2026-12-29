import assert from 'node:assert/strict'
import test from 'node:test'
import { createRegistry } from './registry.mjs'
import { composeMacPermissionReport, projectMacPermissionReport } from './mac-permission-report.mjs'
import { reportDelayMs } from './registry/report-recovery.mjs'

const admin = { id: 'admin', role: 'admin', label: 'Admin', issuer: 'issuer', subject: 'a', sites: [] }
const device = { id: 'mac1', name: 'Test Mac', site: 'lab', generation: 4, fingerprint: 'a'.repeat(64) }
const common = { arch: 'arm64', space: 'enough', requiredMiB: 128 }
const start = Date.parse('2026-12-27T00:00:00.000Z')

function fixture(t) {
  t.mock.timers.enable({ apis: ['Date'], now: start })
  const registry = createRegistry({
    db: ':memory:', devices: [device], members: [admin],
    organization: { id: 'org', label: 'Test' }, sites: [{ id: 'lab', label: 'Lab' }],
  })
  t.after(() => registry.close())
  const body = sequence => ({ id: device.id, generation: device.generation, sequence, version: '1.0.0' })
  const submit = report => assert.deepEqual(registry.report(device.fingerprint, report), { accepted: true })
  const detail = () => registry.detail(admin, device.id, false, false, false, false, true).device
  return { registry, body, submit, detail, project: () => projectMacPermissionReport(detail()) }
}

test('native preflights use the existing report schema and keep an unconfirmed result unknown', t => {
  const f = fixture(t)
  f.submit(composeMacPermissionReport(f.body(1), common, { screen: true, input: false }))
  t.mock.timers.tick(1000)
  const report = composeMacPermissionReport(f.body(2), common, { screen: false, input: true })
  assert.deepEqual(Object.keys(report).sort(), ['generation', 'id', 'os', 'preflight', 'sequence', 'version'])
  assert.deepEqual(report.preflight, { ...common, screen: 'unknown', input: 'granted' })
  assert.throws(() => f.registry.report(device.fingerprint, { ...report, restarted: true }),
    { code: 'invalid-report' })
  assert.throws(() => f.registry.report(device.fingerprint, {
    ...report, generation: device.generation + 1,
  }), { status: 403 })
  f.submit(report)
  assert.deepEqual(f.project(), {
    generation: device.generation, receivedAt: new Date().toISOString(),
    screen: { status: 'unknown', change: 'changed' },
    input: { status: 'granted', change: 'changed' },
  })
  assert.deepEqual(composeMacPermissionReport(f.body(3), common, { screen: 'restart-required', input: true }).preflight,
    { ...common, screen: 'unknown', input: 'unknown' })
})

test('explicit registry reports preserve claimed denial and restart separately for each permission', t => {
  const f = fixture(t)
  const submit = (sequence, screen, input) => f.submit({
    ...f.body(sequence), os: 'macos', preflight: { ...common, screen, input },
  })
  submit(1, 'granted', 'unknown')
  t.mock.timers.tick(1000)
  // Fixture exercises registry semantics. These statuses do not prove an OS event.
  submit(2, 'denied', 'restart-required')
  assert.deepEqual(f.project(), {
    generation: device.generation, receivedAt: new Date().toISOString(),
    screen: { status: 'denied', change: 'revoked' },
    input: { status: 'restart-required', change: 'changed' },
  })
  t.mock.timers.tick(1000)
  submit(3, 'granted', 'granted')
  assert.deepEqual(f.project().screen, { status: 'granted', change: 'recovered' })
  assert.deepEqual(f.project().input, { status: 'granted', change: 'recovered' })
  t.mock.timers.tick(reportDelayMs + 1)
  assert.equal(f.project().receivedAt, null)
  assert.deepEqual(f.project().screen, { status: 'unknown', change: 'incomparable' })
})

test('gaps, omitted preflights, and backward receipt times break the registry baseline', t => {
  const f = fixture(t)
  const check = (sequence, screen) =>
    f.submit(composeMacPermissionReport(f.body(sequence), common, { screen, input: true }))
  check(1, true)
  t.mock.timers.tick(1000)
  check(3, false)
  assert.equal(f.project().screen.change, 'incomparable')
  f.submit({ ...f.body(4), os: 'macos' })
  assert.equal(f.project().receivedAt, null)
  check(5, true)
  assert.equal(f.project().screen.change, 'incomparable')
  t.mock.timers.setTime(start)
  check(6, false)
  assert.equal(f.project().receivedAt, null)
  assert.equal(f.project().screen.change, 'incomparable')
  assert.equal(projectMacPermissionReport(f.detail(), new Date(start - 1).toISOString()).receivedAt, null)
})
