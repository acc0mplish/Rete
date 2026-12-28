import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { createRegistry } from './registry.mjs'
import { validClientQuery } from './server/http.mjs'

const now = Date.parse('2026-12-27T00:00:00Z')
const at = offset => new Date(now + offset).toISOString()
const admin = { id: 'admin', issuer: 'issuer', subject: 'a', label: 'Admin', role: 'admin', sites: [] }
const viewer = { ...admin, id: 'viewer', subject: 'v', role: 'viewer', sites: ['north'] }
const reader = {
  id: 'reader', organizationId: 'org', siteId: 'north',
  groupId: createHash('sha256').update(JSON.stringify(['north', 'Lab'])).digest('hex'),
  permission: 'inventory:read', expiresAt: at(3600_000),
}
const terminal = 'terminal'
const clipboard = 'clipboard.text-image'
const evidence = (version, effective = 'allow') => ({ version, local: 'allow', effective })
const both = (version, effective) => ({
  [terminal]: evidence(version, effective), [clipboard]: evidence(version, effective),
})
const ids = page => page.items.map(row => row.id)
const invalid = { status: 400, code: 'invalid-query' }
const expired = { status: 400, code: 'cursor-expired' }
const unavailable = { status: 503, code: 'unavailable' }

function device(number, site = 'north', name = `Desk ${number}`) {
  return { id: `pc${number}`, site, name, generation: 1, fingerprint: number.toString(16).padStart(64, '0') }
}

function fixture(t, devices = [device(1)]) {
  t.mock.timers.enable({ apis: ['Date'], now })
  const directory = mkdtempSync(join(tmpdir(), 'rete-policy-changes-'))
  const db = join(directory, 'registry.sqlite')
  let registry
  let sql
  t.after(() => {
    registry?.close()
    sql?.close()
    rmSync(directory, { recursive: true, force: true })
  })
  function reopen({ installations = devices, collectionOutages = [] } = {}) {
    registry?.close()
    registry = undefined
    registry = createRegistry({
      db, devices: installations, collectionOutages, members: [admin, viewer], serviceReaders: [reader],
      organization: { id: 'org', label: 'Organization' },
      sites: [{ id: 'north', label: 'North' }, { id: 'south', label: 'South' }],
      plannedAssets: [{ id: 'planned', name: 'Desk planned', site: 'north' }],
      versionTargets: { linux: '2.0.0' },
    })
  }
  reopen()
  sql = new DatabaseSync(db)
  const detail = id => registry.detail(admin, id).device
  function report({ id, generation, fingerprint }, sequence, policyObservation, fields = {}) {
    assert.deepEqual(registry.report(fingerprint, {
      id, generation, sequence, os: 'linux', version: '2.0.0',
      ...(policyObservation === undefined ? {} : { policyObservation }), ...fields,
    }), { accepted: true })
  }
  return {
    sql, reopen, report,
    get registry() { return registry },
    list: (query = {}, member = admin) => registry.list(member, new URLSearchParams(query)),
    pair(installation, previous = both(2), latest = both(1), fields = {}) {
      report(installation, 1, previous, fields)
      report(installation, 2, latest, fields)
    },
    suspend(id) {
      registry.controlReport(admin, id, { action: 'suspend', revision: detail(id).reportControl.revision })
    },
    group(...deviceIds) {
      const targets = deviceIds.map(id => ({ id, editVersion: detail(id).editVersion }))
      registry.assign(admin, { targets, changes: { group: 'Lab' } })
      return detail(deviceIds[0]).group.id
    },
  }
}

test('change filter grammar is shared by HTTP and registry and restricted to administrators', t => {
  const f = fixture(t)
  f.group('pc1')
  const ordinary = f.list()
  const service = f.registry.serviceInventory(reader, new URLSearchParams())
  assert.deepEqual(ids(service), ['pc1'])
  for (const module of [terminal, clipboard]) {
    for (const condition of ['lower', 'changed', 'incomparable']) {
      const policyReport = `${module}:${condition}`
      const params = new URLSearchParams({ policyReport })
      assert.equal(validClientQuery(params), true, policyReport)
      assert.equal(f.list(params).policyReport, policyReport)
      assert.throws(() => f.list(params, viewer), { status: 403, code: 'forbidden' })
      assert.throws(() => f.list(params, { ...viewer, role: 'admin' }), { status: 403, code: 'forbidden' })
      assert.throws(() => f.registry.serviceInventory(reader, params), invalid)
    }
  }
  for (const raw of [
    'policyReport=', 'policyReport=clipboard:lower', 'policyReport=terminal:LOWER',
    'policyReport=terminal:changed%20', 'policyReport=terminal:incomparable:lower',
    'policyReport=terminal:lower&policyReport=terminal:changed',
  ]) {
    const params = new URLSearchParams(raw)
    assert.equal(validClientQuery(params), false, raw)
    assert.throws(() => f.list(params), invalid, raw)
  }
  assert.deepEqual(f.list(), ordinary)
  assert.equal(ordinary.planned, 1)
  for (const response of [ordinary, f.list({}, viewer), service]) {
    assert.doesNotMatch(JSON.stringify(response), /"policyReport"/)
  }
})

test('each module compares versions and effective values independently', t => {
  const devices = Array.from({ length: 5 }, (_, index) => device(index + 1))
  const f = fixture(t, devices)
  f.pair(devices[0], both(2), { [terminal]: evidence(1), [clipboard]: evidence(2, 'deny') })
  f.pair(devices[1], both(2), { [terminal]: evidence(2, 'approval_required'), [clipboard]: evidence(1) })
  f.pair(devices[2], both(2), both(3, 'deny'))
  f.pair(devices[3], both(2), both(2))
  f.pair(devices[4], both(2), { [terminal]: evidence(2) })

  const ordinary = f.list()
  for (const [policyReport, expected] of [
    ['terminal:lower', ['pc1']], ['terminal:changed', ['pc2']], ['terminal:incomparable', []],
    ['clipboard.text-image:lower', ['pc2']], ['clipboard.text-image:changed', ['pc1']],
    ['clipboard.text-image:incomparable', ['pc5']],
  ]) {
    const page = f.list({ policyReport })
    assert.equal(page.policyReport, policyReport)
    assert.equal(page.planned, 0)
    assert.equal(page.total, expected.length)
    assert.deepEqual(page.items, expected.map(id => ({ ...ordinary.items.find(row => row.id === id), policyReport })))
    assert.doesNotMatch(JSON.stringify(page), /"(sequence|policyObservation|observation|effective|local|binding)"/)
  }
  const history = f.registry.detail(admin, 'pc1', true, true).device.policyHistory
  assert.deepEqual(history.map(row => [row.sequence, row.observation.terminal.version]), [[2, 1], [1, 2]])
})

test('missing observations, sequence gaps and reversed receipts stay incomparable', t => {
  const devices = Array.from({ length: 7 }, (_, index) => device(index + 1))
  const f = fixture(t, devices)
  f.report(devices[1], 1, both(3))
  f.pair(devices[2], both(3), { [clipboard]: evidence(2) })
  f.pair(devices[3], { [clipboard]: evidence(3) }, both(2))
  f.report(devices[4], 1, both(3))
  f.report(devices[4], 3, both(2))
  f.report(devices[5], 1, both(3))
  f.report(devices[5], 2, undefined)
  f.report(devices[5], 3, both(2))
  f.pair(devices[6])
  f.sql.prepare(`
    UPDATE report_history SET received_at = ?
    WHERE sequence = 1 AND binding = (SELECT binding FROM assignment WHERE id = 'pc7')
  `).run(at(1))

  assert.deepEqual(ids(f.list({ policyReport: 'terminal:incomparable' })), devices.map(row => row.id))
  assert.deepEqual(ids(f.list({ policyReport: 'terminal:unknown' })), ['pc1', 'pc3'])
  assert.deepEqual(ids(f.list({ policyReport: 'clipboard.text-image:lower' })), ['pc3', 'pc4'])
  for (const condition of ['lower', 'changed']) {
    assert.deepEqual(ids(f.list({ policyReport: `terminal:${condition}` })), [])
  }
})

test('eligibility excludes suspended, outage, delayed, future and retired installations', t => {
  const devices = [device(1), device(2, 'south'), device(3), device(4), device(5)]
  const f = fixture(t, devices)
  f.pair(devices[2])
  t.mock.timers.setTime(now + 180_001)
  for (const installation of devices.filter(row => row.id !== 'pc3')) f.pair(installation)
  f.reopen({ collectionOutages: [{ site: 'south', lastConfirmedAt: at(0) }] })
  f.suspend('pc1')
  f.sql.exec("UPDATE installation SET active = 0 WHERE id = 'pc5'")
  f.sql.prepare("UPDATE installation SET received_at = ? WHERE id = 'pc4'").run(at(180_002))
  // Invalid evidence on ineligible installations is outside the comparison.
  f.sql.exec("UPDATE report_history SET policy_observation = 'null'")

  const page = f.list({ policyReport: 'terminal:incomparable' })
  assert.deepEqual(ids(page), ['pc1', 'pc2', 'pc3', 'pc4'])
  assert.deepEqual(page.collection.map(outage => outage.site.id), ['south'])
  assert.deepEqual(page.reportModeCounts, { accepting: 3, suspended: 1 })
  assert.deepEqual(ids(f.list({ policyReport: 'terminal:lower' })), [])
})

test('replacement history starts with the new binding', t => {
  const first = device(1)
  const f = fixture(t, [first])
  f.pair(first)
  assert.deepEqual(ids(f.list({ policyReport: 'terminal:lower' })), ['pc1'])

  const replacement = { ...first, generation: 2, fingerprint: device(2).fingerprint }
  f.reopen({ installations: [replacement] })
  assert.deepEqual(ids(f.list({ policyReport: 'terminal:incomparable' })), ['pc1'])
  f.report(replacement, 1, both(2))
  assert.deepEqual(ids(f.list({ policyReport: 'terminal:incomparable' })), ['pc1'])
  f.report(replacement, 2, both(2, 'deny'))
  assert.deepEqual(ids(f.list({ policyReport: 'terminal:changed' })), ['pc1'])
  assert.deepEqual(ids(f.list({ policyReport: 'terminal:lower' })), [])
})

test('migration leaves latest SQL NULL incomparable even with current observations', t => {
  const first = device(1)
  const f = fixture(t, [first])
  f.pair(first)
  f.sql.exec('ALTER TABLE report_history DROP COLUMN policy_observation')
  f.reopen()
  const query = { policyReport: 'terminal:incomparable' }
  assert.deepEqual(ids(f.list(query)), ['pc1'])
  assert.deepEqual(ids(f.list({ policyReport: 'terminal:allow' })), ['pc1'])
  assert.deepEqual(ids(f.list({ policyReport: 'terminal:lower' })), [])
  f.report(first, 3, both(2))
  assert.deepEqual(ids(f.list(query)), ['pc1'])
  f.report(first, 4, both(1))
  assert.deepEqual(ids(f.list({ policyReport: 'terminal:lower' })), ['pc1'])
})

test('only the latest two observations matter and selected corruption fails closed', t => {
  const first = device(1)
  const f = fixture(t, [first])
  f.pair(first, both(3), both(2))
  f.report(first, 3, both(1))
  const query = { policyReport: 'terminal:lower' }
  const update = f.sql.prepare('UPDATE report_history SET policy_observation = ? WHERE sequence = ?')
  update.run('{broken', 1)
  assert.deepEqual(ids(f.list(query)), ['pc1'])
  const ordinary = f.list()
  for (const sequence of [2, 3]) {
    for (const corrupt of [
      '{broken', 'null', '[]', '{}', JSON.stringify({ ...both(1), unsupported: evidence(1) }),
      JSON.stringify({ [terminal]: evidence(1), [clipboard]: { ...evidence(1), version: 0 } }),
    ]) {
      update.run(corrupt, sequence)
      assert.throws(() => f.list(query), unavailable, `${sequence}: ${corrupt}`)
    }
    update.run(JSON.stringify(both(sequence === 2 ? 2 : 1)), sequence)
  }
  for (const mismatch of [both(2), { [terminal]: evidence(1) }, both(1, 'deny')]) {
    update.run(JSON.stringify(mismatch), 3)
    assert.throws(() => f.list(query), unavailable)
  }
  update.run(JSON.stringify(both(1)), 3)
  const current = f.sql.prepare('UPDATE report_policy_observation SET observation = ?, sequence = ?')
  for (const [observation, sequence] of [
    ['{broken', 3], [JSON.stringify({ ...both(1), unsupported: evidence(1) }), 3],
    [JSON.stringify({ ...both(1), [clipboard]: evidence(0) }), 3],
    [JSON.stringify(both(1)), 2],
  ]) {
    current.run(observation, sequence)
    assert.throws(() => f.list(query), unavailable)
  }
  // SQL NULL history still requires validation of any stored current observation.
  update.run(null, 3)
  assert.throws(() => f.list(query), unavailable)
  current.run(JSON.stringify({ ...both(1), unsupported: evidence(1) }), 3)
  assert.throws(() => f.list(query), unavailable)
  current.run(JSON.stringify(both(1)), 3)
  update.run(JSON.stringify(both(1)), 3)
  f.sql.prepare('UPDATE report_history SET received_at = ? WHERE sequence = 3').run(at(-1))
  assert.throws(() => f.list(query), unavailable)
  f.sql.exec('DELETE FROM report_history WHERE sequence = 3')
  assert.throws(() => f.list(query), unavailable)
  assert.deepEqual(f.list(), ordinary)
})

test('change pages intersect existing filters and keep counts and cursor scope', t => {
  const devices = [
    device(1), device(2), device(3), device(4, 'north', 'Lobby'), device(5), device(6, 'south'),
  ]
  const f = fixture(t, devices)
  for (const installation of devices) {
    const latest = installation.id === 'pc3' ? both(2) : both(1)
    f.pair(installation, both(2), latest, {
      features: { profile: 'full', modules: { terminal: 'available' } },
    })
  }
  const group = f.group('pc1', 'pc2', 'pc3', 'pc4')
  const query = {
    site: 'north', group, q: ' desk ', os: 'linux', assignmentGap: 'owner',
    policyReport: 'terminal:lower', reportMode: 'accepting', feature: terminal,
    featureStatus: 'available', versionState: 'met', status: 'normal', limit: '1',
  }
  // An unrelated corrupt row excluded by the search prefilter must not block this page.
  f.sql.exec(`
    UPDATE report_history SET policy_observation = 'null'
    WHERE binding = (SELECT binding FROM assignment WHERE id = 'pc4')
  `)
  const page = f.list(query)
  assert.deepEqual(ids(page), ['pc1'])
  assert.equal(page.items[0].policyReport, query.policyReport)
  assert.equal(page.total, 2)
  assert.equal(page.planned, 0)
  assert.deepEqual(page.reportModeCounts, { accepting: 2, suspended: 0 })
  assert.equal(page.featureCounts.available, 2)
  assert.equal(page.versionCounts.met, 2)
  assert.deepEqual(page.counts, { normal: 2, delayed: 0, 'long-unreported': 0, 'never-reported': 0, pending: 0 })
  const cursor = page.nextCursor
  assert.ok(cursor)
  const next = f.list({ ...query, cursor })
  assert.deepEqual(ids(next), ['pc2'])
  assert.equal(next.policyReport, query.policyReport)
  assert.equal(next.items[0].policyReport, query.policyReport)
  assert.equal(next.nextCursor, null)
  assert.throws(() => f.list({ ...query, policyReport: 'terminal:changed', cursor }), expired)
  assert.throws(() => f.list({ ...query, policyReport: 'clipboard.text-image:lower', cursor }), expired)
  const { policyReport, ...withoutPolicy } = query
  assert.throws(() => f.list({ ...withoutPolicy, cursor }), expired)
})

test('same-millisecond reports invalidate cursors even when matching rows are identical', t => {
  const [first, second] = [device(1), device(2)]
  const f = fixture(t, [first, second])
  f.pair(first, both(3), both(2))
  f.pair(second, both(3), both(2))
  const query = { policyReport: 'terminal:lower', limit: '1' }
  const page = f.list(query)
  assert.ok(page.nextCursor)
  const prior = f.list({ ...query, cursor: page.nextCursor })
  assert.deepEqual(ids(prior), ['pc2'])
  f.report(second, 3, both(1))
  const newPage = f.list(query)
  assert.ok(newPage.nextCursor)
  const next = f.list({ ...query, cursor: newPage.nextCursor })
  assert.deepEqual(next.items, prior.items)
  assert.equal(next.total, prior.total)
  assert.throws(() => f.list({ ...query, cursor: page.nextCursor }), expired)
})

test('cursor rechecks report eligibility at the exact freshness boundary', t => {
  const [first, second] = [device(1), device(2)]
  const f = fixture(t, [first, second])
  f.pair(first)
  t.mock.timers.tick(60_000)
  f.pair(second)
  const query = { policyReport: 'terminal:lower', limit: '1' }
  const { nextCursor: cursor } = f.list(query)
  assert.ok(cursor)
  t.mock.timers.tick(120_000)
  assert.deepEqual(ids(f.list({ ...query, cursor })), ['pc2'])
  t.mock.timers.tick(1)
  assert.throws(() => f.list({ ...query, cursor }), expired)
  assert.deepEqual(ids(f.list(query)), ['pc2'])
  assert.deepEqual(ids(f.list({ policyReport: 'terminal:incomparable' })), ['pc1'])
})
