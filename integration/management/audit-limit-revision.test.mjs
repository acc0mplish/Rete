import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { assignGroup, auditConfig, pc, rival } from './audit-operator-test-helpers.mjs'
import { createRegistry } from './registry.mjs'
import { makeAuditRecord } from './registry/device-audit-fixture.mjs'
import { admin, device, start, viewer } from './tests/relay-alerts-fixture.mjs'

const sameSite = device(2)
const otherSite = device(3, 20, 'b')
const login = '1'.repeat(32)
const replacementLogin = '2'.repeat(32)
const revision = 'synthetic-grant-v1'
const denied = { status: 403, code: 'denied' }
const forbidden = { status: 403, code: 'forbidden' }
const grant = target => ({ ...target, revision, canQuery: true, canExport: true })

function fixture(t, dependencies, overrides = {}) {
  t.mock.timers.enable({ apis: ['Date'], now: start })
  const dir = mkdtempSync(join(tmpdir(), 'rete-audit-limit-'))
  const db = join(dir, 'registry.sqlite')
  let registry, witness
  t.after(() => {
    witness?.close()
    registry?.close()
    rmSync(dir, { recursive: true, force: true })
  })
  registry = createRegistry({
    ...auditConfig, db, syntheticDeviceAudits: true,
    sites: [...auditConfig.sites, { id: 'b', label: 'Site B' }],
    devices: [pc, sameSite, otherSite], ...overrides,
  }, dependencies)
  const audit = registry.auditQueries
  if (audit) {
    for (const [target, group, event] of [
      [pc, 'Group A', 0], [sameSite, 'Group B', 1], [otherSite, 'Group A', 2],
    ]) {
      assignGroup(registry, target, group)
      registry.deviceAudit(target.fingerprint, {
        id: target.id, generation: target.generation, first: 1,
        records: [makeAuditRecord(undefined, { event })],
      })
    }
    witness = new DatabaseSync(db, { readOnly: true })
  }
  return {
    registry,
    group: device => registry.detail(admin, device.id).device.group.id,
    preview: (target = pc, actor = admin, extra = {}) => audit.preview(actor, login, {
      id: target.id, generation: target.generation, from: start, until: start + 1, ...extra,
    }),
    export: (entry, actor = admin, session = login) => audit.export(actor, session, entry.previewId),
    receipts: () => witness.prepare('SELECT * FROM audit_export_receipts ORDER BY rowid').all(),
    denials: () => witness.prepare('SELECT * FROM audit_permission_denials ORDER BY rowid').all(),
  }
}

test('trusted registry resolver narrows the same admin across two sites and distinct groups', t => {
  let allowed
  const calls = []
  const f = fixture(t, {
    auditLimit(target) {
      calls.push(target)
      return allowed.has(target.site) && allowed.get(target.site) === target.group ? grant(target) : null
    },
  })
  allowed = new Map([[pc.site, f.group(pc)]])
  const selected = f.preview()
  assert.deepEqual(selected.rows.map(row => row.event), [0])
  assert.throws(() => f.preview(sameSite), denied)
  assert.throws(() => f.preview(otherSite), denied)
  assert.throws(() => f.preview(pc, { ...viewer, role: 'admin' }), forbidden)
  assert.throws(() => f.export(selected, viewer), forbidden)
  assert.throws(() => f.export(selected, rival), forbidden)
  assert.throws(() => f.export(selected, admin, replacementLogin), forbidden)
  assert.deepEqual(f.export(selected), { version: 1, rows: selected.rows })
  const target = device => ({
    organization: auditConfig.organization.id, site: device.site, group: f.group(device),
    actorId: admin.id, login,
  })
  assert.deepEqual(calls, [target(pc), target(sameSite), target(otherSite), target(pc)])
  assert.ok(calls.every(Object.isFrozen))

  allowed = new Map([[otherSite.site, f.group(otherSite)]])
  const remote = f.preview(otherSite)
  assert.deepEqual(remote.rows.map(row => row.event), [2])
  assert.deepEqual(f.export(remote), { version: 1, rows: remote.rows })
  assert.throws(() => f.preview(), denied)
  const receipts = f.receipts()
  assert.equal(receipts.length, 2)
  for (const [receipt, device] of [[receipts[0], pc], [receipts[1], otherSite]]) {
    const scope = JSON.parse(receipt.scope)
    assert.deepEqual([scope.organization, scope.site, scope.group, scope.id, scope.generation, scope.revision],
      [auditConfig.organization.id, device.site, f.group(device), device.id, device.generation, login])
    assert.deepEqual([receipt.subject, receipt.role, receipt.outcome, receipt.row_count],
      [admin.subject, 'admin', 'exported', 1])
    assert.equal(receipt.scope.includes(revision), false)
  }
})

test('registry rechecks query-only, withdrawal, exceptions, policy revision and group edit version', t => {
  let resolve = target => ({ ...grant(target), canExport: false })
  const f = fixture(t, { auditLimit: target => resolve(target) })
  const queryOnly = f.preview()
  assert.equal(queryOnly.rows.length, 1)
  assert.throws(() => f.export(queryOnly), forbidden)
  for (const next of [
    () => null,
    () => { throw new Error('synthetic authority offline') },
    target => ({ ...grant(target), revision: 'synthetic-grant-v2' }),
  ]) {
    resolve = grant
    const selected = f.preview()
    resolve = next
    assert.throws(() => f.export(selected), forbidden)
  }
  resolve = grant
  const selected = f.preview()
  assignGroup(f.registry, pc, 'Temporary group')
  assignGroup(f.registry, pc, 'Group A')
  assert.throws(() => f.export(selected), forbidden)
  const receipts = f.receipts()
  assert.deepEqual(receipts.map(row => [row.outcome, row.scope, row.row_count]),
    Array.from({ length: 5 }, () => ['denied', null, 0]))
  const [denial] = f.denials()
  assert.deepEqual([denial.operation, denial.correlation_id], ['export', receipts[0].correlation_id])
  assert.equal(JSON.parse(denial.scope).organization, auditConfig.organization.id)
  assert.equal(denial.scope.includes(revision), false)
  assert.equal(f.preview().rows.length, 1)
})

for (const [name, auditLimit] of [
  ['explicit undefined', undefined],
  ['explicit null', null],
  ['non-function', {}],
  ['async resolver', async target => grant(target)],
  ['unknown authority', () => undefined],
  ['invalid scope', target => ({ ...grant(target), organization: 'other-org' })],
  ['invalid permission', target => ({ ...grant(target), canQuery: 'true' })],
]) {
  test(`registry denies ${name} without trusting config, member or request authority`, t => {
    const f = fixture(t, { auditLimit }, { auditLimit: grant })
    assert.throws(() => f.preview(pc, { ...admin, auditLimit: grant }, { auditLimit: grant }), denied)
    assert.throws(() => f.preview(pc, { ...viewer, role: 'admin', auditLimit: grant }), forbidden)
    assert.deepEqual(f.receipts(), [])
  })
}

test('absent registry dependency preserves roles and ignores ordinary config and request options', t => {
  const f = fixture(t, undefined, { auditLimit: () => null })
  const selected = f.preview(pc, { ...rival, auditLimit: null }, { auditLimit: null })
  assert.equal(selected.rows.length, 1)
  assert.throws(() => f.preview(pc, { ...viewer, role: 'admin' }), forbidden)
  assert.throws(() => f.export(selected, viewer), forbidden)
  assert.deepEqual(f.export(selected, rival), { version: 1, rows: selected.rows })
})

test('trusted allow cannot enable disabled synthetic audit', t => {
  const dependencies = { auditLimit: t.mock.fn(grant) }
  const disabled = fixture(t, dependencies, { syntheticDeviceAudits: false })
  assert.equal(disabled.registry.auditQueries, null)
  assert.throws(() => disabled.registry.deviceAudit(pc.fingerprint, {}), { status: 404, code: 'not-found' })
  assert.equal(dependencies.auditLimit.mock.callCount(), 0)
})
