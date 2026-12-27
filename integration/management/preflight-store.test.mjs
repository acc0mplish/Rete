import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { createRegistry } from './registry.mjs'

const device = { id: 'pc1', site: 'a', generation: 1, fingerprint: 'a'.repeat(64), name: 'Office PC' }
const admin = { id: 'admin', role: 'admin', label: 'Admin', issuer: 'issuer', subject: 'admin', sites: [] }
const viewers = ['a', 'b'].map(site => ({
  id: site, role: 'viewer', label: site, issuer: 'issuer', subject: site, sites: [site],
}))
const preflight = {
  arch: 'arm64', requiredMiB: 128, space: 'enough',
  session: 'wayland', capture: 'approval-required', input: 'unknown',
}
const frontendBuild = { profile: 'full', terminal: true, clipboard: false }
const report = (sequence, evidence = {}) => ({
  id: device.id, generation: device.generation, sequence, os: 'linux', version: '1.0.0', ...evidence,
})
const detail = (registry, member = admin) => registry.detail(member, device.id).device

function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), 'rete-preflight-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  const db = join(directory, 'fleet.sqlite')
  return {
    open(inspect, devices = [device]) {
      const registry = createRegistry({
        db, devices, organization: { id: 'org', label: 'Organization' },
        sites: [{ id: 'a', label: 'Site A' }, { id: 'b', label: 'Site B' }],
        members: [admin, ...viewers],
      })
      try {
        return inspect(registry)
      } finally {
        registry.close()
      }
    },
    sql(inspect) {
      const connection = new DatabaseSync(db)
      try {
        return inspect(connection)
      } finally {
        connection.close()
      }
    },
  }
}

test('latest preflight is scoped to detail and survives restart until an accepted omission', t => {
  const { open, sql } = fixture(t)
  const snapshot = open(registry => {
    assert.equal(Object.hasOwn(detail(registry), 'preflight'), false)
    assert.deepEqual(registry.report(device.fingerprint, report(1, { preflight, frontendBuild })), { accepted: true })
    const observed = detail(registry, viewers[0])
    assert.match(observed.lastReportAt, /^\d{4}-\d{2}-\d{2}T.*Z$/)
    assert.deepEqual(observed.preflight, { ...preflight, receivedAt: observed.lastReportAt })
    assert.deepEqual(observed.frontendBuild, { ...frontendBuild, receivedAt: observed.lastReportAt })
    assert.deepEqual(observed.recentReports, [{
      sequence: 1, os: 'linux', version: '1.0.0', receivedAt: observed.lastReportAt,
    }])
    assert.throws(() => detail(registry, viewers[1]), { status: 404, code: 'not-found' })
    const [listed] = registry.list(admin, new URLSearchParams()).items
    assert.equal(Object.hasOwn(listed, 'preflight'), false)
    return observed.preflight
  })

  open(registry => {
    assert.throws(() => registry.report(device.fingerprint, report(1)), { status: 409, code: 'invalid-sequence' })
    assert.throws(() => registry.report('b'.repeat(64), report(2)), { status: 403, code: 'forbidden' })
    assert.throws(() => registry.report(device.fingerprint, report(2, { preflight: null })), {
      status: 400, code: 'invalid-report',
    })
    assert.deepEqual(detail(registry).preflight, snapshot)
    registry.report(device.fingerprint, report(2, { frontendBuild }))
    assert.equal(Object.hasOwn(detail(registry), 'preflight'), false)
    assert.deepEqual(sql(db => db.prepare('SELECT * FROM report_preflight').all()), [])
  })
  open(registry => assert.equal(Object.hasOwn(detail(registry), 'preflight'), false))
})

for (const [transition, devices] of [
  ['site move', [{ ...device, site: 'b' }]],
  ['replacement', [{ ...device, generation: 2, fingerprint: 'b'.repeat(64) }]],
  ['retirement', []],
]) {
  test(`${transition} removes the stored preflight`, t => {
    const { open, sql } = fixture(t)
    open(registry => registry.report(device.fingerprint, report(1, { preflight })))
    open(registry => {
      assert.deepEqual(sql(db => db.prepare('SELECT * FROM report_preflight').all()), [])
      if (devices.length) assert.equal(Object.hasOwn(detail(registry), 'preflight'), false)
      else assert.throws(() => detail(registry), { status: 404, code: 'not-found' })
    }, devices)
  })
}

for (const [operation, evidence] of [
  ['UPDATE', { preflight: { ...preflight, space: 'insufficient' } }],
  ['DELETE', {}],
]) {
  test(`preflight ${operation} failure rolls back the report and permits retry`, t => {
    const { open, sql } = fixture(t)
    const next = report(2, evidence)
    open(registry => {
      registry.report(device.fingerprint, report(1, { preflight, frontendBuild }))
      const before = detail(registry)
      sql(db => db.exec(`
        CREATE TRIGGER test_preflight_failure BEFORE ${operation} ON report_preflight
        BEGIN SELECT RAISE(ABORT, 'injected preflight failure'); END;
      `))
      assert.throws(() => registry.report(device.fingerprint, next), /injected preflight failure/)
      const actual = detail(registry)
      for (const key of ['preflight', 'frontendBuild', 'lastReportAt', 'recentReports']) {
        assert.deepEqual(actual[key], before[key])
      }
      sql(db => db.exec('DROP TRIGGER test_preflight_failure'))
      assert.deepEqual(registry.report(device.fingerprint, next), { accepted: true })
      const retried = detail(registry)
      assert.deepEqual(retried.preflight, evidence.preflight && {
        ...evidence.preflight, receivedAt: retried.lastReportAt,
      })
    })
  })
}
