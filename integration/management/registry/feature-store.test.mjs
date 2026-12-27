import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { createRegistry } from '../registry.mjs'

const fingerprint = 'a'.repeat(64)
const replacement = 'b'.repeat(64)
const device = { id: 'pc1', site: 'a', generation: 1, fingerprint, name: 'Office PC' }
const admin = { id: 'admin', role: 'admin', label: 'Admin', issuer: 'issuer', subject: 'admin', sites: [] }
const viewer = { ...admin, id: 'viewer', role: 'viewer', subject: 'viewer', sites: ['b'] }
const first = { profile: 'controller', modules: { terminal: 'policy-blocked', 'core.host': 'not-applicable' } }
const second = { profile: 'full', modules: { terminal: 'available' } }
const report = (sequence, generation = 1) => ({ id: device.id, generation, sequence, os: 'linux', version: '1.0.0' })
const detail = registry => registry.detail(admin, device.id).device

function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), 'rete-features-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  const db = join(directory, 'fleet.sqlite')
  return {
    open(inspect, devices = [device]) {
      const registry = createRegistry({
        db, devices, organization: { id: 'org', label: 'Organization' },
        sites: [{ id: 'a', label: 'Site A' }, { id: 'b', label: 'Site B' }],
        members: [admin, viewer],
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

const rows = sql => sql(db => db.prepare('SELECT sequence FROM report_features').all()).map(row => row.sequence)

function assertMissing(registry) {
  const { profile, capabilities } = detail(registry)
  assert.deepEqual(profile, { kind: 'missing', reason: 'not-collected', observedAt: null })
  assert.deepEqual(capabilities, [])
}

test('current snapshot is scoped to detail, survives restart, and clears on omission', t => {
  const { open, sql } = fixture(t)
  const original = open(registry => {
    assertMissing(registry)
    registry.report(fingerprint, { ...report(1), features: first })
    const { profile, capabilities, lastReportAt, recentReports } = detail(registry)
    assert.deepEqual(profile, { kind: 'observed', value: 'controller', observedAt: lastReportAt })
    assert.deepEqual(capabilities.map(({ id, available, reportedStatus }) => ({ id, available, reportedStatus })), [
      { id: 'terminal', available: { kind: 'observed', value: false, observedAt: lastReportAt }, reportedStatus: 'policy-blocked' },
      { id: 'core.host', available: { kind: 'observed', value: false, observedAt: lastReportAt }, reportedStatus: 'not-applicable' },
    ])
    assert.deepEqual(recentReports, [{ sequence: 1, receivedAt: lastReportAt, os: 'linux', version: '1.0.0' }])
    const [item] = registry.list(admin, new URLSearchParams()).items
    for (const field of ['profile', 'capabilities', 'features']) assert.equal(Object.hasOwn(item, field), false)
    assert.throws(() => registry.detail(viewer, device.id), { status: 404, code: 'not-found' })
    return { profile, capabilities }
  })
  open(registry => {
    assert.throws(() => registry.report(fingerprint, { ...report(1), features: second }), { status: 409 })
    assert.throws(() => registry.report(replacement, { ...report(2), features: second }), { status: 403 })
    assert.throws(() => registry.report(fingerprint, { ...report(2), features: {} }), { status: 400 })
    const { profile, capabilities } = detail(registry)
    assert.deepEqual({ profile, capabilities }, original)
    assert.deepEqual(rows(sql), [1])
    registry.report(fingerprint, { ...report(2), features: second })
    assert.deepEqual(rows(sql), [2])
    assert.equal(detail(registry).profile.value, 'full')
    registry.report(fingerprint, report(3))
    assertMissing(registry)
    assert.deepEqual(rows(sql), [])
  })
  open(assertMissing)
})

for (const [name, devices] of [
  ['site move', [{ ...device, site: 'b' }]],
  ['replacement', [{ ...device, generation: 2, fingerprint: replacement }]],
  ['retirement', []],
]) {
  test(`${name} purges the previous binding snapshot`, t => {
    const { open, sql } = fixture(t)
    open(registry => registry.report(fingerprint, { ...report(1), features: first }))
    open(registry => {
      assert.deepEqual(rows(sql), [])
      if (devices.length) assertMissing(registry)
      else assert.throws(() => detail(registry), { status: 404 })
    }, devices)
  })
}

test('feature write failure rolls back the report and allows the same sequence to be retried', t => {
  const { open, sql } = fixture(t)
  open(registry => {
    registry.report(fingerprint, { ...report(1), features: first })
    const next = { ...report(2), features: second }
    sql(db => db.exec(`
      CREATE TRIGGER reject_features BEFORE UPDATE ON report_features
      BEGIN SELECT RAISE(ABORT, 'injected feature write failure'); END;
    `))
    assert.throws(() => registry.report(fingerprint, next), /injected feature write failure/)
    assert.deepEqual(rows(sql), [1])
    assert.equal(detail(registry).profile.value, 'controller')
    assert.deepEqual(detail(registry).recentReports.map(row => row.sequence), [1])
    sql(db => db.exec('DROP TRIGGER reject_features'))
    assert.deepEqual(registry.report(fingerprint, next), { accepted: true })
    assert.deepEqual(rows(sql), [2])
  })
})

test('a snapshot for another sequence is hidden and removed during reconciliation', t => {
  const { open, sql } = fixture(t)
  open(registry => {
    registry.report(fingerprint, { ...report(1), features: first })
    sql(db => db.exec('UPDATE installation SET sequence = 2'))
    assertMissing(registry)
  })
  open(registry => {
    assertMissing(registry)
    assert.deepEqual(rows(sql), [])
  })
})
