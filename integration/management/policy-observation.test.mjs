import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { createRegistry } from './registry.mjs'
import { createPolicyObservations } from './registry/policy-observation.mjs'
import { validateReport } from './registry/validation.mjs'

const device = { id: 'pc1', site: 'a', generation: 1, fingerprint: 'a'.repeat(64), name: 'Office PC' }
const admin = { id: 'admin', role: 'admin', label: 'Admin', issuer: 'issuer', subject: 'admin', sites: [] }
const preflight = {
  arch: 'arm64', requiredMiB: 128, space: 'enough',
  session: 'wayland', capture: 'approval-required', input: 'unknown',
}
const frontendBuild = { profile: 'full', terminal: true, clipboard: false }
const features = { profile: 'controller', modules: { 'core.host': 'not-applicable' } }
const terminal = { version: 7, local: 'allow', effective: 'approval_required' }
const clipboard = { version: 4, local: 'deny', effective: 'deny' }
const policyObservation = { terminal, 'clipboard.text-image': clipboard }
const report = (sequence, evidence = {}) => ({
  id: device.id, generation: device.generation, sequence, os: 'linux', version: '1.0.0', ...evidence,
})
const detail = registry => registry.detail(admin, device.id).device

function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), 'rete-policy-observation-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  const db = join(directory, 'fleet.sqlite')
  function sql(inspect) {
    const connection = new DatabaseSync(db)
    try {
      return inspect(connection)
    } finally {
      connection.close()
    }
  }
  return {
    open(inspect, devices = [device]) {
      const registry = createRegistry({
        db, devices, organization: { id: 'org', label: 'Organization' },
        sites: [{ id: 'a', label: 'Site A' }, { id: 'b', label: 'Site B' }],
        members: [admin],
      })
      try {
        return inspect(registry)
      } finally {
        registry.close()
      }
    },
    sql,
    read(module, ids = [device.id]) {
      return sql(connection => createPolicyObservations(connection).readMany(ids, module))
    },
    stored() {
      return sql(connection => connection.prepare('SELECT * FROM report_policy_observation').all())
    },
  }
}

test('policy observations require supported modules and exact, consistent entries', () => {
  for (const observation of [
    undefined, null, [], 'allow', {}, { unsupported: terminal }, { terminal, unsupported: clipboard },
    { terminal: [] }, { terminal: null }, { terminal: { version: 1, local: 'allow' } },
    { terminal: { ...terminal, note: 'free text' } },
    ...[0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, '1'].map(version => ({ terminal: { ...terminal, version } })),
    { terminal: { ...terminal, local: 'approval_required' } },
    { terminal: { ...terminal, effective: 'unknown' } },
    { terminal: { ...terminal, local: 'deny' } },
    { terminal: { ...clipboard, effective: 'allow' } },
  ]) {
    assert.throws(() => validateReport(report(1, { policyObservation: observation })), {
      status: 400, code: 'invalid-report',
    })
  }
  for (const observation of [{ terminal }, { 'clipboard.text-image': clipboard }, policyObservation]) {
    validateReport(report(1, { policyObservation: observation, frontendBuild, preflight }))
    validateReport(report(1, { policyObservation: observation, features, preflight }))
  }
})

test('latest policy observations survive restart, stay private, and disappear on accepted omission', t => {
  const { open, read, stored } = fixture(t)
  const receivedAt = open(registry => {
    assert.deepEqual(registry.report(device.fingerprint, report(1, {
      policyObservation, frontendBuild, preflight,
    })), { accepted: true })
    const observed = detail(registry)
    const receivedAt = observed.lastReportAt
    assert.equal(new Date(receivedAt).toISOString(), receivedAt)
    assert.deepEqual(observed.frontendBuild, { ...frontendBuild, receivedAt })
    assert.deepEqual(observed.preflight, { ...preflight, receivedAt })
    assert.deepEqual(observed.recentReports, [{ sequence: 1, os: 'linux', version: '1.0.0', receivedAt }])
    assert.equal(Object.hasOwn(observed, 'policyObservation'), false)
    const [listed] = registry.list(admin, new URLSearchParams()).items
    assert.equal(Object.hasOwn(listed, 'policyObservation'), false)
    assert.deepEqual(read('terminal', ['missing', device.id]), new Map([[device.id, { ...terminal, receivedAt }]]))
    assert.deepEqual(read('clipboard.text-image'), new Map([[device.id, { ...clipboard, receivedAt }]]))
    assert.deepEqual(read('terminal', []), new Map())
    return receivedAt
  })

  open(registry => {
    const previous = new Map([[device.id, { ...terminal, receivedAt }]])
    assert.deepEqual(read('terminal'), previous)
    assert.throws(() => registry.report(device.fingerprint, report(1)), { status: 409, code: 'invalid-sequence' })
    assert.throws(() => registry.report(device.fingerprint, report(2, { policyObservation: {} })), {
      status: 400, code: 'invalid-report',
    })
    assert.deepEqual(read('terminal'), previous)

    const newer = { version: 2, local: 'allow', effective: 'allow' }
    registry.report(device.fingerprint, report(2, { policyObservation: { terminal: newer }, features, preflight }))
    const latest = detail(registry)
    assert.deepEqual(latest.profile, { kind: 'observed', value: features.profile, observedAt: latest.lastReportAt })
    assert.deepEqual(latest.preflight, { ...preflight, receivedAt: latest.lastReportAt })
    assert.deepEqual(read('terminal'), new Map([[device.id, { ...newer, receivedAt: latest.lastReportAt }]]))
    assert.deepEqual(read('clipboard.text-image'), new Map())
    assert.equal(stored().length, 1)
    registry.report(device.fingerprint, report(3))
    assert.deepEqual(read('terminal'), new Map())
    assert.deepEqual(stored(), [])
  })
})

for (const [transition, devices] of [
  ['site move', [{ ...device, site: 'b' }]],
  ['replacement', [{ ...device, generation: 2, fingerprint: 'b'.repeat(64) }]],
  ['retirement', []],
]) {
  test(`${transition} removes stored policy observations`, t => {
    const { open, read, stored } = fixture(t)
    open(registry => registry.report(device.fingerprint, report(1, { policyObservation })))
    open(() => {
      assert.deepEqual(stored(), [])
      assert.deepEqual(read('terminal'), new Map())
    }, devices)
  })
}

test('batch reads exclude noncurrent bindings and sequences, inactive installations, and missing receipts', t => {
  const { open, sql, read } = fixture(t)
  open(registry => registry.report(device.fingerprint, report(1, { policyObservation })))
  for (const [change, restore] of [
    [
      "UPDATE report_policy_observation SET binding = 'old'",
      'UPDATE report_policy_observation SET binding = (SELECT binding FROM assignment)',
    ],
    ['UPDATE report_policy_observation SET sequence = 2', 'UPDATE report_policy_observation SET sequence = 1'],
    ['UPDATE installation SET active = 0', 'UPDATE installation SET active = 1'],
    [
      'UPDATE installation SET received_at = NULL',
      'UPDATE installation SET received_at = (SELECT received_at FROM report_history)',
    ],
  ]) {
    sql(db => db.exec(change))
    assert.deepEqual(read('terminal'), new Map())
    sql(db => db.exec(restore))
    assert.equal(read('terminal').size, 1)
  }
})

for (const [operation, evidence] of [
  ['UPDATE', { policyObservation: { terminal: { ...terminal, version: 8 } } }],
  ['DELETE', {}],
]) {
  test(`policy observation ${operation} failure rolls back the report and permits retry`, t => {
    const { open, sql, read } = fixture(t)
    open(registry => {
      registry.report(device.fingerprint, report(1, { policyObservation, preflight, frontendBuild }))
      const before = detail(registry)
      const previous = read('terminal')
      const next = report(2, evidence)
      sql(db => db.exec(`
        CREATE TRIGGER test_policy_observation_failure BEFORE ${operation} ON report_policy_observation
        BEGIN SELECT RAISE(ABORT, 'injected policy observation failure'); END;
      `))
      assert.throws(() => registry.report(device.fingerprint, next), /injected policy observation failure/)
      const actual = detail(registry)
      for (const key of ['preflight', 'frontendBuild', 'lastReportAt', 'recentReports']) {
        assert.deepEqual(actual[key], before[key])
      }
      assert.deepEqual(read('terminal'), previous)
      sql(db => db.exec('DROP TRIGGER test_policy_observation_failure'))
      assert.deepEqual(registry.report(device.fingerprint, next), { accepted: true })
      const retried = detail(registry)
      const expected = evidence.policyObservation
        ? [[device.id, { ...evidence.policyObservation.terminal, receivedAt: retried.lastReportAt }]]
        : []
      assert.deepEqual(read('terminal'), new Map(expected))
    })
  })
}
