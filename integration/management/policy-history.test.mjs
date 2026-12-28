import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { createRegistry } from './registry.mjs'

const start = Date.parse('2026-12-27T00:00:00.000Z')
const receivedAt = new Date(start).toISOString()
const device = { id: 'pc1', site: 'north', generation: 1, fingerprint: 'a'.repeat(64), name: 'Test PC' }
const admin = { id: 'admin', issuer: 'issuer', subject: 'a', label: 'Admin', role: 'admin', sites: [] }
const viewer = { ...admin, id: 'viewer', subject: 'v', role: 'viewer', sites: ['north'] }
const group = 'Lab'
const reader = {
  id: 'reader', organizationId: 'org', siteId: device.site,
  groupId: createHash('sha256').update(JSON.stringify([device.site, group])).digest('hex'),
  permission: 'inventory:read', expiresAt: '2099-01-01T00:00:00.000Z',
}
const terminal = { version: 7, local: 'allow', effective: 'approval_required' }
const clipboard = { version: 12, local: 'deny', effective: 'deny' }
const both = { terminal, 'clipboard.text-image': clipboard }

function fixture(t) {
  t.mock.timers.enable({ apis: ['Date'], now: start })
  const directory = mkdtempSync(join(tmpdir(), 'rete-policy-history-'))
  const db = join(directory, 'registry.sqlite')
  let sql
  let registry
  let installation
  t.after(() => {
    registry?.close()
    sql?.close()
    rmSync(directory, { recursive: true, force: true })
  })
  function reopen({ replacement = device, collectionOutages = [] } = {}) {
    sql?.close()
    sql = undefined
    registry?.close()
    registry = undefined
    installation = replacement
    registry = createRegistry({
      db, devices: [installation], organization: { id: 'org', label: 'Organization' },
      sites: [{ id: device.site, label: 'North' }], members: [admin, viewer], collectionOutages, serviceReaders: [reader],
    })
    sql = new DatabaseSync(db)
    return registry
  }
  reopen()
  return {
    reopen,
    get sql() { return sql },
    get registry() { return registry },
    submit(sequence, policyObservation) {
      return registry.report(installation.fingerprint, {
        id: installation.id, generation: installation.generation, sequence, os: 'linux', version: '1.0.0',
        ...(policyObservation !== undefined && { policyObservation }),
      })
    },
    detail: () => registry.detail(admin, device.id, true, true).device,
    rows: () => sql.prepare('SELECT * FROM report_history ORDER BY sequence DESC').all(),
  }
}

test('policy history persists exactly the latest 20 accepted reports, including missing observations', t => {
  const f = fixture(t)
  const expected = []
  for (let sequence = 1; sequence <= 21; sequence++) {
    const observation = sequence === 21 ? undefined
      : sequence % 2 ? both : { terminal: { ...terminal, version: sequence } }
    assert.deepEqual(f.submit(sequence, observation), { accepted: true })
    expected.unshift({ sequence, observation: observation ?? null })
    t.mock.timers.tick(1000)
  }
  expected.pop()
  const rows = f.rows()
  assert.deepEqual(rows.map(({ sequence, policy_observation }) => ({
    sequence, observation: policy_observation === null ? null : JSON.parse(policy_observation),
  })), expected)
  assert.throws(() => f.submit(21, both), { status: 409, code: 'invalid-sequence' })
  assert.throws(() => f.submit(22, {}), { status: 400, code: 'invalid-report' })
  assert.deepEqual(f.rows(), rows)

  f.reopen()
  const detail = f.detail()
  assert.deepEqual(detail.policyHistory, expected)
  assert.deepEqual(detail.recentReports, rows.map(({ sequence, received_at, os, version }) => ({
    sequence, receivedAt: received_at, os, version,
  })))
  assert.deepEqual(detail.policyEvidence, { terminal: null, 'clipboard.text-image': null })
})

test('migration and reconstructed rows preserve SQL NULL despite existing current evidence', t => {
  const f = fixture(t)
  assert.deepEqual(f.submit(1, both), { accepted: true })
  const current = f.registry.detail(admin, device.id, true).device
  assert.deepEqual(current.policyEvidence.terminal, { ...terminal, receivedAt })

  f.sql.exec('ALTER TABLE report_history DROP COLUMN policy_observation')
  f.reopen()
  assert.equal(f.rows()[0].policy_observation, null)
  const migrated = f.detail()
  assert.deepEqual(migrated.recentReports, current.recentReports)
  assert.deepEqual(migrated.policyEvidence, current.policyEvidence)
  assert.deepEqual(migrated.policyHistory, [{ sequence: 1, observation: null }])

  f.sql.exec('DELETE FROM report_history')
  f.reopen()
  assert.equal(f.rows()[0].policy_observation, null)
  const reconstructed = f.detail()
  assert.deepEqual(reconstructed.recentReports, current.recentReports)
  assert.deepEqual(reconstructed.policyEvidence, current.policyEvidence)
  assert.deepEqual(reconstructed.policyHistory, [{ sequence: 1, observation: null }])

  t.mock.timers.tick(1000)
  assert.deepEqual(f.submit(3, { terminal }), { accepted: true })
  f.reopen()
  assert.deepEqual(f.detail().policyHistory, [
    { sequence: 3, observation: { terminal } }, { sequence: 1, observation: null },
  ])
})

test('policy history is opt-in and administrator-only', t => {
  const f = fixture(t)
  assert.deepEqual(f.submit(1, both), { accepted: true })
  const { registry } = f
  registry.assign(admin, {
    targets: [{ id: device.id, editVersion: f.detail().editVersion }], changes: { group },
  })
  const ordinary = registry.detail(admin, device.id)
  const service = registry.serviceInventory(reader, new URLSearchParams())
  assert.deepEqual(service.items.map(({ id }) => id), [device.id])
  const policyOnly = registry.detail(admin, device.id, true)
  assert.deepEqual(f.detail(), {
    ...policyOnly.device, policyHistory: [{ sequence: 1, observation: both }],
  })
  assert.deepEqual(registry.detail(admin, device.id, false, false), ordinary)
  for (const member of [viewer, { ...viewer, role: 'admin' }]) {
    assert.throws(() => registry.detail(member, device.id, true, true), { status: 403, code: 'forbidden' })
  }
  for (const response of [
    ordinary, policyOnly, service, registry.detail(viewer, device.id),
    registry.list(admin, new URLSearchParams()), registry.list(viewer, new URLSearchParams()),
  ]) {
    assert.doesNotMatch(JSON.stringify(response), /"(policyHistory|policyObservation|policy_observation|observation)"/)
  }
})

test('selected corrupt historical observation fails closed without affecting ordinary detail', t => {
  const f = fixture(t)
  assert.deepEqual(f.submit(1, both), { accepted: true })
  assert.deepEqual(f.submit(2, { terminal }), { accepted: true })
  const ordinary = f.registry.detail(admin, device.id)
  const policyOnly = f.registry.detail(admin, device.id, true)
  const update = f.sql.prepare('UPDATE report_history SET policy_observation = ? WHERE sequence = 1')
  for (const invalid of [
    '{broken', 'null', '[]', '{}', JSON.stringify({ unknown: terminal }),
    JSON.stringify({ terminal: { ...terminal, extra: true } }),
    JSON.stringify({ terminal: { ...terminal, local: 'deny' } }),
  ]) {
    update.run(invalid)
    assert.throws(f.detail, { status: 503 })
    assert.deepEqual(f.registry.detail(admin, device.id), ordinary)
    assert.deepEqual(f.registry.detail(admin, device.id, true), policyOnly)
  }
})

test('latest history row must match current sequence, receive time and non-null evidence', t => {
  const f = fixture(t)
  assert.deepEqual(f.submit(1, both), { accepted: true })
  assert.deepEqual(f.submit(2, both), { accepted: true })
  const policyOnly = f.registry.detail(admin, device.id, true)
  for (const different of [
    { terminal },
    { ...both, terminal: { ...terminal, version: 8 } },
    { ...both, terminal: { ...terminal, effective: 'deny' } },
    { ...both, 'clipboard.text-image': { ...clipboard, local: 'allow' } },
  ]) {
    f.sql.prepare('UPDATE report_history SET policy_observation = ? WHERE sequence = 2')
      .run(JSON.stringify(different))
    assert.throws(f.detail, { status: 503 })
  }
  f.sql.prepare('UPDATE report_history SET policy_observation = ?, received_at = ? WHERE sequence = 2')
    .run(JSON.stringify(both), new Date(start - 1000).toISOString())
  assert.throws(f.detail, { status: 503 })
  f.sql.prepare('UPDATE report_history SET received_at = ? WHERE sequence = 2').run(receivedAt)
  f.sql.exec('DELETE FROM report_history WHERE sequence = 2')
  assert.throws(f.detail, { status: 503 })
  assert.deepEqual(f.registry.detail(admin, device.id, true).device.policyEvidence, policyOnly.device.policyEvidence)
})

test('unreported, delayed, invalid or future receipt, outage and suspension omit history', t => {
  const f = fixture(t)
  assert.equal(Object.hasOwn(f.detail(), 'policyHistory'), false)
  assert.deepEqual(f.submit(1, both), { accepted: true })
  assert.equal(f.detail().policyHistory.length, 1)

  t.mock.timers.setTime(start + 180_001)
  assert.equal(f.detail().reportState, 'delayed')
  assert.equal(Object.hasOwn(f.detail(), 'policyHistory'), false)

  t.mock.timers.setTime(start - 1)
  const futurePolicyOnly = f.registry.detail(admin, device.id, true).device
  assert.deepEqual(futurePolicyOnly.policyEvidence.terminal, { ...terminal, receivedAt })
  assert.deepEqual(f.detail(), futurePolicyOnly)

  t.mock.timers.setTime(start)
  const setReceipt = f.sql.prepare('UPDATE installation SET received_at = ? WHERE id = ?')
  setReceipt.run('invalid-date', device.id)
  assert.equal(Object.hasOwn(f.detail(), 'policyHistory'), false)
  setReceipt.run(receivedAt, device.id)

  f.reopen({ collectionOutages: [{ site: device.site, lastConfirmedAt: receivedAt }] })
  assert.equal(f.detail().reportState, 'normal')
  assert.ok(f.detail().collectionOutage)
  assert.equal(Object.hasOwn(f.detail(), 'policyHistory'), false)

  f.reopen()
  f.registry.controlReport(admin, device.id, { action: 'suspend', revision: f.detail().reportControl.revision })
  assert.equal(f.detail().reportState, 'normal')
  assert.equal(Object.hasOwn(f.detail(), 'policyHistory'), false)
})

test('replacement clears old binding history and starts at the new generation', t => {
  const f = fixture(t)
  assert.deepEqual(f.submit(1, both), { accepted: true })
  const replacement = { ...device, generation: 2, fingerprint: 'b'.repeat(64) }
  f.reopen({ replacement })
  assert.deepEqual(f.rows(), [])
  assert.equal(Object.hasOwn(f.detail(), 'policyHistory'), false)
  assert.deepEqual(f.submit(1, { 'clipboard.text-image': clipboard }), { accepted: true })
  assert.deepEqual(f.detail().policyHistory, [{ sequence: 1, observation: { 'clipboard.text-image': clipboard } }])
})

test('downstream write failure rolls back policy history insertion and pruning', t => {
  const f = fixture(t)
  for (let sequence = 1; sequence <= 20; sequence++) {
    assert.deepEqual(f.submit(sequence, both), { accepted: true })
  }
  const before = f.detail()
  const rows = f.rows()
  f.sql.exec(`
    CREATE TRIGGER reject_latest_observation BEFORE UPDATE ON report_policy_observation
    BEGIN SELECT RAISE(ABORT, 'synthetic observation failure'); END;
  `)
  assert.throws(() => f.submit(21, { terminal }), /synthetic observation failure/)
  assert.deepEqual(f.rows(), rows)
  assert.deepEqual(f.detail(), before)

  f.sql.exec('DROP TRIGGER reject_latest_observation')
  assert.deepEqual(f.submit(21, { terminal }), { accepted: true })
  assert.deepEqual(f.detail().policyHistory, [
    { sequence: 21, observation: { terminal } }, ...before.policyHistory.slice(0, 19),
  ])
})
