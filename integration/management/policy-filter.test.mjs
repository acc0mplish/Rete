import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { createRegistry } from './registry.mjs'
import { validClientQuery } from './server/http.mjs'

const now = Date.parse('2026-12-27T00:00:00Z')
const admin = { id: 'admin', issuer: 'issuer', subject: 'a', label: 'Admin', role: 'admin', sites: [] }
const viewer = { ...admin, id: 'viewer', subject: 'v', label: 'Viewer', role: 'viewer', sites: ['north'] }
const invalid = { status: 400, code: 'invalid-query' }
const expired = { status: 400, code: 'cursor-expired' }
const forbidden = { status: 403, code: 'forbidden' }
const allow = 'terminal:allow'
const unknown = 'terminal:unknown'

function device(number, site = 'north', name = `Desk ${number}`) {
  return { id: `pc${number}`, name, site, generation: 1, fingerprint: String(number).repeat(64) }
}

function fixture(t, devices = [device(1), device(2)], overrides = {}) {
  t.mock.timers.enable({ apis: ['Date'], now })
  const directory = mkdtempSync(join(tmpdir(), 'rete-policy-filter-'))
  const db = join(directory, 'fleet.sqlite')
  const open = options => createRegistry({
    db, devices, members: [admin, viewer],
    sites: [{ id: 'north', label: 'North' }, { id: 'south', label: 'South' }],
    organization: { id: 'org', label: 'Organization' },
    plannedAssets: [{ id: 'planned', name: 'Desk planned', site: 'north' }],
    versionTargets: { linux: '2.0.0' },
    ...overrides, ...options,
  })
  let registry
  t.after(() => {
    registry?.close()
    rmSync(directory, { recursive: true, force: true })
  })
  registry = open()
  const detail = id => registry.detail(admin, id).device
  return {
    db,
    list: (query = {}, member = admin) => registry.list(member, new URLSearchParams(query)),
    detail,
    report({ id, generation, fingerprint }, policyObservation, fields = {}) {
      registry.report(fingerprint, {
        id, generation, sequence: 1, os: 'linux', version: '1.0.0',
        ...(policyObservation === undefined ? {} : { policyObservation }), ...fields,
      })
    },
    suspend(id) {
      registry.controlReport(admin, id, { action: 'suspend', revision: detail(id).reportControl.revision })
    },
    group(ids) {
      const targets = ids.map(id => ({ id, editVersion: detail(id).editVersion }))
      registry.assign(admin, { targets, changes: { group: 'Support' } })
      return detail(ids[0]).group.id
    },
    replaceDevices(replacements) {
      registry.close()
      registry = null
      registry = open({ devices: replacements })
    },
  }
}

const observation = (effective, local = 'allow') => ({ version: 912, local, effective })
const terminalAllow = { terminal: observation('allow') }
const ids = page => page.items.map(row => row.id)

test('policy report query grammar agrees at HTTP and registry boundaries', t => {
  const { list } = fixture(t)
  assert.equal(validClientQuery(new URLSearchParams()), true)
  for (const module of ['terminal', 'clipboard.text-image']) {
    for (const state of ['allow', 'approval_required', 'deny', 'unknown']) {
      const query = new URLSearchParams({ policyReport: `${module}:${state}` })
      assert.equal(validClientQuery(query), true)
      assert.equal(list(query).policyReport, `${module}:${state}`)
    }
  }
  for (const input of [
    'policyReport', 'policyReport=', 'policyReport=allow', 'policyReport=terminal:',
    'policyReport=clipboard:allow', 'policyReport=Terminal:allow', 'policyReport=terminal:ALLOW',
    'policyReport=terminal:approval-required', 'policyReport=terminal:allow:deny',
    'policyReport=terminal:allow%20', 'policyReport=terminal:allow%0A',
    'policyReport=terminal:allow&policyReport=terminal:allow',
    'policyReport=terminal:allow&policyReport=clipboard.text-image:deny',
  ]) {
    const query = new URLSearchParams(input)
    assert.equal(validClientQuery(query), false, input)
    assert.throws(() => list(query), invalid, input)
  }
})

test('policy filters use effective values by module and preserve ordinary scoped responses', t => {
  const devices = [device(1), device(2), device(3), device(4), device(5, 'south')]
  const [first, otherModule, legacy, never, remote] = devices
  const fleet = fixture(t, devices)
  fleet.report(first, {
    terminal: observation('approval_required'),
    'clipboard.text-image': observation('deny', 'deny'),
  })
  fleet.report(otherModule, { 'clipboard.text-image': observation('allow') })
  fleet.report(legacy)
  fleet.report(remote, terminalAllow)

  const baseline = fleet.list()
  const policyReport = 'terminal:approval_required'
  const filtered = fleet.list({ policyReport })
  assert.equal(filtered.policyReport, policyReport)
  assert.equal(filtered.planned, 0)
  assert.deepEqual(filtered.items, [{ ...baseline.items.find(row => row.id === first.id), policyReport }])
  assert.deepEqual(ids(fleet.list({ policyReport: 'clipboard.text-image:deny' })), [first.id])
  assert.deepEqual(ids(fleet.list({ policyReport: 'clipboard.text-image:unknown' })), [legacy.id, never.id, remote.id])
  assert.deepEqual(ids(fleet.list({ policyReport: unknown })), [otherModule.id, legacy.id, never.id])
  assert.deepEqual(ids(fleet.list({ policyReport: allow, site: 'north' })), [])
  assert.deepEqual(ids(fleet.list({ policyReport: allow, site: 'south' })), [remote.id])
  assert.throws(() => fleet.list({ policyReport }, viewer), forbidden)
  assert.throws(() => fleet.list({ policyReport: allow, site: 'south' }, viewer), forbidden)
  assert.deepEqual(ids(fleet.list({}, viewer)), devices.slice(0, 4).map(row => row.id))
  assert.deepEqual(fleet.list({ site: 'south' }, viewer).items, [])

  assert.equal(baseline.planned, 1)
  for (const value of [baseline, ...baseline.items]) {
    for (const field of ['policyReport', 'policyObservation', 'observation', 'local', 'effective', 'binding', 'sequence']) {
      assert.equal(Object.hasOwn(value, field), false, field)
    }
  }
  assert.equal(Object.hasOwn(fleet.detail(first.id), 'policyReport'), false)
  assert.deepEqual(fleet.list(), baseline)
})

test('suspension and site outage hide reported policy and keep collection scope', t => {
  const devices = [device(1), device(2), device(3, 'south')]
  const fleet = fixture(t, devices, {
    collectionOutages: [{ site: 'south', lastConfirmedAt: new Date(now).toISOString() }],
  })
  for (const installation of devices) fleet.report(installation, terminalAllow)
  fleet.suspend('pc2')
  assert.equal(fleet.detail('pc2').reportState, 'normal')
  assert.equal(fleet.detail('pc3').reportState, 'normal')

  const allowed = fleet.list({ policyReport: allow })
  assert.deepEqual(ids(allowed), ['pc1'])
  assert.deepEqual(allowed.collection, fleet.list().collection)
  assert.deepEqual(allowed.collection.map(outage => outage.site.id), ['south'])
  assert.deepEqual(allowed.siteDiagnostics, [])
  const hidden = fleet.list({ policyReport: unknown })
  assert.deepEqual(ids(hidden), ['pc2', 'pc3'])
  assert.deepEqual(hidden.reportModeCounts, { accepting: 1, suspended: 1 })
  assert.deepEqual(hidden.siteDiagnostics.map(({ site, registered, affected, cause }) =>
    [site.id, registered, affected, cause]), [['south', 1, 1, 'collection-outage']])
})

test('policy filtering composes with site, group, search, OS and downstream counts', t => {
  const devices = [
    device(1), device(2), device(3), device(4, 'north', 'Lobby'), device(5), device(6), device(7, 'south'),
  ]
  const fleet = fixture(t, devices)
  const features = { profile: 'full', modules: { terminal: 'available' } }
  for (const installation of devices) {
    const reported = installation.id === 'pc6' ? { terminal: observation('deny') } : terminalAllow
    fleet.report(installation, reported, {
      os: installation.id === 'pc3' ? 'windows' : 'linux',
      version: installation.id === 'pc2' ? '2.0.0' : '1.0.0',
      features,
    })
  }
  const group = fleet.group(['pc1', 'pc2', 'pc3', 'pc4', 'pc6'])
  const query = {
    site: 'north', group, q: ' desk ', os: 'linux', policyReport: allow,
    reportMode: 'accepting', feature: 'terminal', featureStatus: 'available',
    versionState: 'met', status: 'normal',
  }
  const page = fleet.list(query)
  assert.deepEqual(ids(page), ['pc2'])
  assert.equal(page.total, 1)
  assert.equal(page.planned, 0)
  assert.deepEqual(page.reportModeCounts, { accepting: 2, suspended: 0 })
  assert.equal(page.featureCounts.available, 2)
  assert.deepEqual(page.versionCounts, { below: 1, met: 1, unknown: 0, unconfigured: 0 })
  assert.deepEqual(page.counts, { normal: 1, delayed: 0, 'long-unreported': 0, 'never-reported': 0, pending: 0 })
})

test('policy cursor rejects filter changes, filter removal and non-admin reuse', t => {
  const devices = [device(1), device(2)]
  const fleet = fixture(t, devices)
  for (const installation of devices) fleet.report(installation, terminalAllow)
  const query = { policyReport: allow, limit: '1' }
  const page = fleet.list(query)
  assert.deepEqual(ids(page), ['pc1'])
  assert.equal(page.total, 2)
  const cursor = page.nextCursor
  assert.ok(cursor)
  const continuation = fleet.list({ ...query, cursor })
  assert.deepEqual(ids(continuation), ['pc2'])
  assert.deepEqual(continuation.items.map(row => row.policyReport), [allow])
  assert.equal(continuation.nextCursor, null)
  assert.throws(() => fleet.list({ ...query, policyReport: unknown, cursor }), expired)
  assert.throws(() => fleet.list({ ...query, policyReport: 'clipboard.text-image:allow', cursor }), expired)
  assert.throws(() => fleet.list({ limit: '1', cursor }), expired)
  assert.throws(() => fleet.list({ ...query, cursor }, viewer), forbidden)
})

test('policy cursor expires when a report crosses the three-minute freshness boundary', t => {
  const [first, second] = [device(1), device(2)]
  const fleet = fixture(t, [first, second])
  fleet.report(first, terminalAllow)
  t.mock.timers.tick(60_000)
  fleet.report(second, terminalAllow)

  const query = { policyReport: allow, limit: '1' }
  const { nextCursor: cursor } = fleet.list(query)
  assert.ok(cursor)
  t.mock.timers.tick(120_000)
  assert.deepEqual(ids(fleet.list({ ...query, cursor })), [second.id])
  t.mock.timers.tick(1)
  assert.throws(() => fleet.list({ ...query, cursor }), expired)
  assert.deepEqual(ids(fleet.list(query)), [second.id])
  assert.deepEqual(ids(fleet.list({ policyReport: unknown })), [first.id])
})

test('a newer report without policy invalidates the old observation and cursor', t => {
  const devices = [device(1), device(2)]
  const fleet = fixture(t, devices)
  for (const installation of devices) fleet.report(installation, terminalAllow)
  const query = { policyReport: allow, limit: '1' }
  const { nextCursor: cursor } = fleet.list(query)
  assert.ok(cursor)
  fleet.report(devices[1], undefined, { sequence: 2 })
  assert.throws(() => fleet.list({ ...query, cursor }), expired)
  assert.deepEqual(ids(fleet.list(query)), ['pc1'])
  assert.deepEqual(ids(fleet.list({ policyReport: unknown })), ['pc2'])
})

test('only the current report sequence and installation binding can supply policy', t => {
  const first = device(1)
  const fleet = fixture(t, [first])
  fleet.report(first, terminalAllow)
  assert.deepEqual(ids(fleet.list({ policyReport: allow })), [first.id])

  const writer = new DatabaseSync(fleet.db)
  try {
    writer.prepare('UPDATE installation SET sequence = 2 WHERE id = ?').run(first.id)
  } finally {
    writer.close()
  }
  assert.deepEqual(ids(fleet.list({ policyReport: unknown })), [first.id])
  fleet.report(first, terminalAllow, { sequence: 3 })
  assert.deepEqual(ids(fleet.list({ policyReport: allow })), [first.id])

  const replacement = { ...first, generation: 2, fingerprint: 'f'.repeat(64) }
  fleet.replaceDevices([replacement])
  assert.deepEqual(ids(fleet.list({ policyReport: unknown })), [first.id])
  fleet.report(replacement, { terminal: observation('deny') })
  assert.deepEqual(ids(fleet.list({ policyReport: 'terminal:deny' })), [first.id])
  assert.equal(fleet.list({ policyReport: allow }).total, 0)
})
