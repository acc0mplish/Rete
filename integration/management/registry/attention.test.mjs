import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { createRegistry } from '../registry.mjs'
import { validClientQuery } from '../server/http.mjs'
import {
  attentionEligible, policyMismatchOf, preflightDiskLow, projectAttentionReasons,
} from './attention.mjs'

const now = Date.parse('2027-01-01T00:00:00Z')
const admin = { id: 'admin', issuer: 'issuer', subject: 'a', label: 'Admin', role: 'admin', sites: [] }
const viewer = { ...admin, id: 'viewer', subject: 'v', label: 'Viewer', role: 'viewer', sites: ['north'] }
const invalid = { status: 400, code: 'invalid-query' }
const expired = { status: 400, code: 'cursor-expired' }
const forbidden = { status: 403, code: 'forbidden' }

function device(number, site = 'north') {
  return {
    id: `pc${number}`,
    name: `Desk ${number}`,
    site,
    generation: 1,
    fingerprint: number.toString(16).padStart(64, '0'),
  }
}

function fixture(t, devices, initial = {}) {
  t.mock.timers.enable({ apis: ['Date'], now })
  const directory = mkdtempSync(join(tmpdir(), 'rete-attention-'))
  const db = join(directory, 'registry.sqlite')
  let registry
  let sql
  t.after(() => {
    registry?.close()
    sql?.close()
    rmSync(directory, { recursive: true, force: true })
  })
  function open({ installations = devices,
    versionTargets = initial.versionTargets === undefined ? { linux: '2.0.0' } : initial.versionTargets,
    collectionOutages = initial.collectionOutages ?? [], dependencies = initial.dependencies } = {}) {
    registry?.close()
    registry = createRegistry({
      db,
      devices: installations,
      members: [admin, viewer],
      sites: [{ id: 'north', label: 'North' }, { id: 'south', label: 'South' }],
      organization: { id: 'org', label: 'Organization' },
      plannedAssets: [{ id: 'planned', name: 'Desk planned', site: 'north' }],
      ...(collectionOutages.length === 0 ? {} : { collectionOutages }),
      ...(versionTargets === null ? {} : { versionTargets }),
    }, dependencies ?? {})
  }
  open()
  sql = new DatabaseSync(db)
  return {
    sql,
    open,
    get registry() { return registry },
    report(installation, body = {}) {
      const { sequence = 1, os = 'linux', version = '2.0.0', ...evidence } = body
      assert.deepEqual(registry.report(installation.fingerprint, {
        id: installation.id, generation: installation.generation, sequence, os, version, ...evidence,
      }), { accepted: true })
    },
    list(query = {}, member = admin) {
      return registry.list(member, new URLSearchParams(query))
    },
    detail(id) {
      return registry.detail(admin, id).device
    },
    suspend(id) {
      registry.controlReport(admin, id, { action: 'suspend', revision: this.detail(id).reportControl.revision })
    },
    group(id, label) {
      registry.assign(admin, { targets: [{ id, editVersion: this.detail(id).editVersion }], changes: { group: label } })
      return this.detail(id).group.id
    },
  }
}

const linuxDiskLow = {
  arch: 'x64', requiredMiB: 128, space: 'insufficient', session: 'x11', capture: 'available', input: 'available',
}

test('attention helpers keep absent targets and missing evidence separate from errors', () => {
  assert.deepEqual(projectAttentionReasons({ row: { versionTarget: { target: null, state: 'below' } } }), [])
  assert.deepEqual(projectAttentionReasons({ row: { versionTarget: { target: '2.0.0', state: 'met' } } }), [])
  assert.deepEqual(projectAttentionReasons({
    row: { versionTarget: { target: '2.0.0', state: 'below' } }, updateError: null,
  }), ['version-below'])
  assert.equal(attentionEligible({ site: { id: 'north' }, lastReportAt: null, reportState: 'normal' }, new Map()), false)
  assert.equal(policyMismatchOf({ local: 'deny', effective: 'deny' }), false)
  assert.equal(policyMismatchOf({ local: 'allow', effective: 'approval_required' }), true)
  assert.equal(policyMismatchOf(null), false)
  assert.equal(preflightDiskLow({ space: 'insufficient' }), true)
  assert.equal(preflightDiskLow({ space: 'unknown' }), false)
})

test('attention reasons preserve telemetry categories, deduplicate, and never invent unknown errors', () => {
  for (const reason of ['update-failed', 'permission-required', 'policy-mismatch', 'disk-low']) {
    assert.deepEqual(projectAttentionReasons({ row: {}, updateError: reason }), [reason])
  }
  assert.deepEqual(projectAttentionReasons({ row: {}, updateError: 'unexpected failure' }), [])
  assert.deepEqual(projectAttentionReasons({ row: {}, updateError: '' }), [])
  assert.deepEqual(projectAttentionReasons({ row: {}, updateError: 'version-below' }), [])
  assert.deepEqual(projectAttentionReasons({
    row: { versionTarget: { target: '2.0.0', state: 'below' } },
    updateError: 'permission-required', permissionRequired: true,
  }), ['version-below', 'permission-required'])
  assert.deepEqual(projectAttentionReasons({
    row: {}, updateError: 'policy-mismatch', policyMismatch: true,
  }), ['policy-mismatch'])
  assert.deepEqual(projectAttentionReasons({
    row: {}, updateError: 'disk-low', diskLow: true,
  }), ['disk-low'])
  assert.deepEqual(projectAttentionReasons({ row: {}, updateError: 'update-failed' }), ['update-failed'])
  assert.deepEqual(projectAttentionReasons({
    row: { versionTarget: { target: '2.0.0', state: 'below' } },
    updateError: 'disk-low', diskLow: true, permissionRequired: true,
  }), ['version-below', 'disk-low', 'permission-required'])
})

test('attention query grammar leaves legacy responses unchanged and does not leak admin fields to viewer', t => {
  const pc = device(1)
  const f = fixture(t, [pc])
  f.report(pc, { version: '1.0.0' })
  assert.equal(validClientQuery(new URLSearchParams()), true)
  for (const attention of ['summary', 'only']) {
    const params = new URLSearchParams({ attention })
    assert.equal(validClientQuery(params), true)
    const page = f.list({ attention })
    assert.equal(page.attentionTotal, 1)
    assert.equal(page.attentionUnknown, 0)
    assert.deepEqual(page.items.map(row => row.attentionReasons), [['version-below']])
  }
  for (const raw of [
    'attention=', 'attention=all', 'attention=Summary', 'attention=summary&attention=only',
    'attention=summary&unknown=1',
  ]) {
    const params = new URLSearchParams(raw)
    assert.equal(validClientQuery(params), false, raw)
    assert.throws(() => f.list(params), invalid, raw)
  }
  const legacy = f.list()
  assert.equal(Object.hasOwn(legacy, 'attentionTotal'), false)
  assert.equal(Object.hasOwn(legacy, 'attentionUnknown'), false)
  assert.equal(Object.hasOwn(legacy.items[0], 'attentionReasons'), false)
  assert.equal(legacy.total, 1)
  const viewed = f.list({ attention: 'summary' }, viewer)
  assert.deepEqual(viewed.items.map(row => row.attentionReasons), [['version-below']])
  for (const field of [
    'editVersion', 'policyReport', 'desktopChange', 'preflightChange', 'certificateState',
    'policyObservation', 'observation', 'binding', 'sequence', 'fingerprint',
  ]) {
    assert.equal(Object.hasOwn(viewed.items[0], field), false, field)
  }
  assert.doesNotMatch(JSON.stringify(viewed), /"local"|"effective"|"fingerprint"/)
  assert.throws(() => f.list({ attention: 'summary', policyReport: 'terminal:allow' }, viewer), forbidden)

  assert.equal(Object.hasOwn(legacy, 'selectionCursor'), false)
  const onlyPage = f.list({ attention: 'only' })
  assert.equal(typeof onlyPage.selectionCursor, 'string')
  assert.ok(onlyPage.selectionCursor.length > 0)
  const viewedOnly = f.list({ attention: 'only' }, viewer)
  assert.equal(typeof viewedOnly.selectionCursor, 'string')
  assert.equal(viewedOnly.total, 1)
  assert.deepEqual(viewedOnly.items.map(row => row.attentionReasons), [['version-below']])
})

test('attention reasons use reported evidence, exclude stale/suspended/unreported/outage rows, and paginate only matches', t => {
  const devices = Array.from({ length: 10 }, (_, index) => device(index + 1, index + 1 === 8 ? 'south' : 'north'))
  const [pc1, pc2, pc3, pc4, pc5, pc6, pc7, pc8, pc9, pc10] = devices
  const calls = []
  const consoleAttention = input => {
    calls.push(input)
    return input.id === 'pc5' ? 'update-failed' : null
  }
  const f = fixture(t, devices, {
    collectionOutages: [{ site: 'south', lastConfirmedAt: new Date(now).toISOString() }],
    dependencies: { consoleAttention },
  })
  f.report(pc6, { version: '1.0.0' })
  t.mock.timers.setTime(now + 200_000)
  f.report(pc1, { version: '1.0.0' })
  f.report(pc2, { preflight: linuxDiskLow })
  f.report(pc3, { features: { profile: 'full', modules: { terminal: 'permission-required' } } })
  f.report(pc4, { policyObservation: { terminal: { version: 1, local: 'allow', effective: 'approval_required' } } })
  f.report(pc5, { sequence: 1 })
  f.report(pc5, { sequence: 2 })
  f.report(pc8)
  f.report(pc9)
  f.suspend('pc9')
  f.report(pc10)
  // pc7 never reports.

  const summary = f.list({ attention: 'summary' })
  assert.equal(summary.attentionTotal, 5)
  assert.equal(summary.attentionUnknown, 4)
  assert.equal(summary.total, 10)
  assert.equal(summary.items.length, 10)
  const reasons = Object.fromEntries(summary.items.map(row => [row.id, row.attentionReasons]))
  assert.deepEqual(reasons, {
    pc1: ['version-below'],
    pc2: ['disk-low'],
    pc3: ['permission-required'],
    pc4: ['policy-mismatch'],
    pc5: ['update-failed'],
    pc6: [],
    pc7: [],
    pc8: [],
    pc9: [],
    pc10: [],
  })
  assert.deepEqual([...new Set(calls.map(call => call.id))].sort(),
    ['pc1', 'pc10', 'pc2', 'pc3', 'pc4', 'pc5'])
  for (const call of calls) {
    assert.equal(typeof call.binding, 'string')
    assert.ok(call.binding.length > 0)
  }
  assert.deepEqual({ ...calls.find(call => call.id === 'pc1'), binding: 'binding' }, {
    id: 'pc1', generation: 1, site: 'north', binding: 'binding', sequence: 1,
  })
  assert.deepEqual({ ...calls.find(call => call.id === 'pc5'), binding: 'binding' }, {
    id: 'pc5', generation: 1, site: 'north', binding: 'binding', sequence: 2,
  })

  const only = f.list({ attention: 'only' })
  assert.deepEqual(only.items.map(row => row.id), ['pc1', 'pc2', 'pc3', 'pc4', 'pc5'])
  assert.equal(only.total, 5)
  assert.equal(only.attentionTotal, 5)
  assert.equal(only.attentionUnknown, 4)
  assert.ok(only.items.every(row => row.attentionReasons.length > 0))
  for (const field of ['counts', 'reportModeCounts', 'versionCounts',
    'versionSourceCounts', 'siteDiagnostics']) {
    assert.deepEqual(only[field], summary[field], field)
  }
  assert.equal(only.planned, 0)
  assert.equal(summary.planned, 1)
  assert.deepEqual(only.receiptCounts,
    { waiting: 0, suspendedEmpty: 0, received: 5, suspendedReceived: 0 })

  const first = f.list({ attention: 'only', limit: '2' })
  assert.deepEqual(first.items.map(row => row.id), ['pc1', 'pc2'])
  assert.equal(first.total, 5)
  assert.ok(first.nextCursor)
  const second = f.list({ attention: 'only', limit: '2', cursor: first.nextCursor })
  assert.deepEqual(second.items.map(row => row.id), ['pc3', 'pc4'])
  assert.ok(second.nextCursor)
  const third = f.list({ attention: 'only', limit: '2', cursor: second.nextCursor })
  assert.deepEqual(third.items.map(row => row.id), ['pc5'])
  assert.equal(third.nextCursor, null)
  assert.throws(() => f.list({ attention: 'summary', limit: '2', cursor: first.nextCursor }), expired)
  assert.throws(() => f.list({ limit: '2', cursor: first.nextCursor }), expired)

  const delayed = f.list({ attention: 'summary', status: 'delayed' })
  assert.equal(delayed.attentionTotal, 5)
  assert.equal(delayed.attentionUnknown, 4)
  assert.equal(delayed.total, 1)
  assert.deepEqual(delayed.items.map(row => [row.id, row.attentionReasons]), [['pc6', []]])
  const onlyDelayed = f.list({ attention: 'only', status: 'delayed' })
  assert.equal(onlyDelayed.total, 0)
  assert.deepEqual(onlyDelayed.items, [])
  assert.equal(onlyDelayed.attentionTotal, 5)

  const viewed = f.list({ attention: 'summary' }, viewer)
  assert.equal(viewed.attentionTotal, 5)
  assert.equal(viewed.attentionUnknown, 3)
  assert.equal(viewed.total, 9)
  assert.equal(viewed.items.some(row => row.site.id === 'south'), false)
})

test('attention totals and only-filtering respect scope, search, site, group, and os filters', t => {
  const devices = [device(1), device(2), device(3, 'south'), device(4)]
  const [pc1, pc2, pc3, pc4] = devices
  const f = fixture(t, devices, { versionTargets: { linux: '2.0.0', windows: '2.0.0' } })
  f.report(pc1, { version: '1.0.0' })
  f.report(pc2, { os: 'windows' })
  f.report(pc3, { version: '1.0.0' })
  f.report(pc4)
  const group = f.group('pc1', 'Lab')

  const all = f.list({ attention: 'summary' })
  assert.equal(all.attentionTotal, 2)
  assert.equal(all.attentionUnknown, 0)
  assert.equal(all.total, 4)
  assert.equal(f.list({ attention: 'summary', site: 'north' }).attentionTotal, 1)
  assert.equal(f.list({ attention: 'summary', site: 'south' }).attentionTotal, 1)
  assert.equal(f.list({ attention: 'summary', q: 'Desk 1' }).attentionTotal, 1)
  assert.equal(f.list({ attention: 'summary', q: 'Desk 4' }).attentionTotal, 0)
  assert.equal(f.list({ attention: 'summary', os: 'windows' }).attentionTotal, 0)
  assert.equal(f.list({ attention: 'summary', os: 'linux' }).attentionTotal, 2)
  assert.equal(f.list({ attention: 'summary', group }).attentionTotal, 1)
  assert.equal(f.list({ attention: 'summary', limit: '1' }).attentionTotal, 2)
  assert.equal(f.list({ attention: 'summary' }, viewer).attentionTotal, 1)
})

test('absent version targets stay unconfigured and do not infer version or update errors', t => {
  const devices = [device(1), device(2)]
  const f = fixture(t, devices, { versionTargets: { windows: '2.0.0' } })
  f.report(devices[0], { version: '1.0.0' })
  f.report(devices[1], { version: '1.0.0' })
  const page = f.list({ attention: 'summary' })
  assert.equal(page.attentionTotal, 0)
  assert.equal(page.attentionUnknown, 0)
  for (const row of page.items) {
    assert.deepEqual(row.versionTarget, { target: null, state: 'unconfigured' })
    assert.deepEqual(row.attentionReasons, [])
  }
  assert.equal(Object.hasOwn(page, 'attentionTotal'), true)
})

test('attention=only derives receipt counts from attention matches only', t => {
  const devices = [device(1), device(2)]
  const f = fixture(t, devices)
  f.report(devices[0])
  f.report(devices[1])
  const summary = f.list({ attention: 'summary' })
  assert.equal(summary.total, 2)
  assert.equal(summary.attentionTotal, 0)
  assert.deepEqual(summary.items.map(row => row.attentionReasons), [[], []])
  assert.deepEqual(summary.receiptCounts, { waiting: 0, suspendedEmpty: 0, received: 2, suspendedReceived: 0 })
  assert.equal(typeof summary.items[0].editVersion, 'string')
  assert.ok(summary.items[0].editVersion.length > 0)
  for (const field of ['binding', 'fingerprint', 'sequence', 'local', 'effective']) {
    assert.equal(Object.hasOwn(summary.items[0], field), false, field)
  }
  const only = f.list({ attention: 'only' })
  assert.equal(only.total, 0)
  assert.deepEqual(only.items, [])
  assert.deepEqual(only.receiptCounts, { waiting: 0, suspendedEmpty: 0, received: 0, suspendedReceived: 0 })
  assert.deepEqual(only.reportModeCounts, summary.reportModeCounts)
  assert.deepEqual(only.versionCounts, summary.versionCounts)
  const legacy = f.list()
  assert.equal(legacy.total, 2)
  assert.deepEqual(legacy.receiptCounts, { waiting: 0, suspendedEmpty: 0, received: 2, suspendedReceived: 0 })
  assert.equal(legacy.items.some(row => Object.hasOwn(row, 'attentionReasons')), false)
})

test('attention cursors expire when action evidence swaps rows without changing totals', t => {
  const [pc1, pc2] = [device(1), device(2)]
  let consoleErrors = { pc1: 'update-failed', pc2: 'disk-low' }
  const f = fixture(t, [pc1, pc2], {
    dependencies: { consoleAttention: input => consoleErrors[input.id] ?? null },
  })
  f.report(pc1)
  f.report(pc2)
  const first = f.list({ attention: 'only', limit: '1' })
  assert.deepEqual(first.items.map(row => row.id), ['pc1'])
  assert.equal(first.total, 2)
  assert.ok(first.nextCursor)
  assert.equal(typeof first.selectionCursor, 'string')
  const selected = f.list({ attention: 'only', limit: '100', cursor: first.selectionCursor })
  assert.deepEqual(selected.items.map(row => row.id), ['pc1', 'pc2'])
  assert.deepEqual(selected.items.map(row => row.attentionReasons), [['update-failed'], ['disk-low']])

  consoleErrors = { pc1: 'disk-low', pc2: 'update-failed' }
  assert.throws(() => f.list({ attention: 'only', limit: '1', cursor: first.nextCursor }), expired)
  assert.throws(() => f.list({ attention: 'only', limit: '100', cursor: first.selectionCursor }), expired)
})

test('attention cursors expire when a normal device becomes stale during paging', t => {
  const [pc1, pc2] = [device(1), device(2)]
  const f = fixture(t, [pc1, pc2])
  f.report(pc1, { version: '1.0.0' })
  t.mock.timers.setTime(now + 100_000)
  f.report(pc2, { version: '1.0.0' })
  const first = f.list({ attention: 'only', limit: '1' })
  assert.deepEqual(first.items.map(row => row.id), ['pc1'])
  assert.equal(first.total, 2)
  assert.ok(first.nextCursor)

  t.mock.timers.setTime(now + 200_000)
  assert.throws(() => f.list({ attention: 'only', limit: '1', cursor: first.nextCursor }), expired)
  const fresh = f.list({ attention: 'only' })
  assert.equal(fresh.total, 1)
  assert.equal(fresh.attentionUnknown, 1)
  assert.deepEqual(fresh.items.map(row => row.id), ['pc2'])
  assert.deepEqual(fresh.items.map(row => row.attentionReasons), [['version-below']])
})

test('consoleBinding validates active installed bindings and returns an immutable fingerprint-free identity', t => {
  const pc = device(1)
  const f = fixture(t, [pc])
  f.report(pc)
  const first = f.registry.consoleBinding('pc1', 1, pc.fingerprint)
  assert.equal(first.id, 'pc1')
  assert.equal(first.site, 'north')
  assert.equal(first.generation, 1)
  assert.equal(first.sequence, 1)
  assert.equal(first.hasReport, true)
  assert.equal(first.suspended, false)
  assert.equal(typeof first.binding, 'string')
  assert.ok(first.binding.length > 0)
  assert.equal(Object.isFrozen(first), true)
  assert.equal(Object.hasOwn(first, 'fingerprint'), false)
  assert.deepEqual(Object.keys(first).sort(),
    ['binding', 'generation', 'hasReport', 'id', 'sequence', 'site', 'suspended'])
  assert.throws(() => { first.sequence = 9 }, TypeError)

  f.report(pc, { sequence: 2 })
  const second = f.registry.consoleBinding('pc1', 1, pc.fingerprint)
  assert.equal(second.sequence, 2)
  assert.equal(second.binding, first.binding)
  assert.equal(second.hasReport, true)
  assert.equal(first.sequence, 1)
  f.suspend('pc1')
  const paused = f.registry.consoleBinding('pc1', 1, pc.fingerprint)
  assert.equal(paused.suspended, true)
  assert.equal(paused.hasReport, true)
  assert.throws(() => f.registry.consoleBinding('pc1', 2, pc.fingerprint), forbidden)
  assert.throws(() => f.registry.consoleBinding('pc1', 1, device(2).fingerprint), forbidden)
  assert.throws(() => f.registry.consoleBinding('pc2', 1, pc.fingerprint), forbidden)

  f.open({ installations: [] })
  assert.throws(() => f.registry.consoleBinding('pc1', 1, pc.fingerprint), forbidden)
})

test('consoleDevice returns a scoped immutable identity and rejects unknown or out-of-scope devices', t => {
  const pc = device(1)
  const south = device(2, 'south')
  const f = fixture(t, [pc, south])
  const before = f.registry.consoleDevice(admin, 'pc1')
  assert.equal(before.id, 'pc1')
  assert.equal(before.site, 'north')
  assert.equal(before.generation, 1)
  assert.equal(before.sequence, 0)
  assert.equal(before.hasReport, false)
  assert.equal(before.suspended, false)
  assert.equal(typeof before.binding, 'string')
  assert.ok(before.binding.length > 0)
  assert.equal(Object.isFrozen(before), true)
  assert.equal(Object.hasOwn(before, 'fingerprint'), false)
  assert.deepEqual(Object.keys(before).sort(),
    ['binding', 'generation', 'hasReport', 'id', 'sequence', 'site', 'suspended'])

  f.report(pc)
  const reported = f.registry.consoleDevice(admin, 'pc1')
  assert.equal(reported.sequence, 1)
  assert.equal(reported.hasReport, true)
  assert.equal(reported.suspended, false)
  assert.equal(reported.binding, before.binding)
  f.suspend('pc1')
  const paused = f.registry.consoleDevice(admin, 'pc1')
  assert.equal(paused.suspended, true)
  assert.equal(paused.hasReport, true)

  assert.equal(f.registry.consoleDevice(viewer, 'pc1').id, 'pc1')
  assert.throws(() => f.registry.consoleDevice(viewer, 'pc2'), { status: 404, code: 'not-found' })
  assert.throws(() => f.registry.consoleDevice(admin, 'pc9'), { status: 404, code: 'not-found' })
  assert.throws(() => f.registry.consoleDevice(admin, 'invalid id'), { status: 404, code: 'not-found' })
})

test('all sortable fields paginate deterministically across scopes and invalidate cursors on sort changes', t => {
  const devices = Array.from({ length: 7 }, (_, index) => device(index + 1, index >= 5 ? 'south' : 'north'))
  const [pc1, pc2, pc3, pc4, pc5] = devices
  const f = fixture(t, devices)
  f.report(pc1, { os: 'linux', version: '1.0.0' })
  f.report(pc4, { os: 'windows', version: '3.0.0' })
  t.mock.timers.setTime(now + 200_000)
  f.report(pc2, { os: 'linux', version: '2.0.0' })
  f.report(pc3, { os: 'windows', version: '1.0.0' })
  f.report(pc5, { os: 'macos', version: '2.0.0' })
  f.group('pc1', 'Zulu')
  f.group('pc2', 'Zulu')
  f.group('pc3', 'Alpha')
  f.group('pc4', 'Alpha')
  const solo = f.group('pc5', 'Solo')

  for (const sort of ['name', 'lastReportAt', 'version', 'os', 'group', 'status']) {
    for (const direction of ['asc', 'desc']) {
      assert.equal(validClientQuery(new URLSearchParams({ sort, direction, site: 'north' })), true,
        `${sort}:${direction}`)
    }
  }
  for (const sort of ['', 'reportState', 'OS', 'groups', 'status-word', 'os,group']) {
    assert.equal(validClientQuery(new URLSearchParams({ sort })), false, sort)
    assert.throws(() => f.list({ sort }), invalid, sort)
  }

  const expected = {
    name: {
      asc: ['pc1', 'pc2', 'pc3', 'pc4', 'pc5', 'pc6', 'pc7'],
      desc: ['pc7', 'pc6', 'pc5', 'pc4', 'pc3', 'pc2', 'pc1'],
    },
    lastReportAt: {
      asc: ['pc1', 'pc4', 'pc2', 'pc3', 'pc5', 'pc6', 'pc7'],
      desc: ['pc2', 'pc3', 'pc5', 'pc1', 'pc4', 'pc6', 'pc7'],
    },
    version: {
      asc: ['pc1', 'pc3', 'pc2', 'pc5', 'pc4', 'pc6', 'pc7'],
      desc: ['pc4', 'pc2', 'pc5', 'pc1', 'pc3', 'pc6', 'pc7'],
    },
    os: {
      asc: ['pc1', 'pc2', 'pc5', 'pc3', 'pc4', 'pc6', 'pc7'],
      desc: ['pc3', 'pc4', 'pc5', 'pc1', 'pc2', 'pc6', 'pc7'],
    },
    group: {
      asc: ['pc3', 'pc4', 'pc5', 'pc1', 'pc2', 'pc6', 'pc7'],
      desc: ['pc1', 'pc2', 'pc5', 'pc3', 'pc4', 'pc6', 'pc7'],
    },
    status: {
      asc: ['pc1', 'pc4', 'pc6', 'pc7', 'pc2', 'pc3', 'pc5'],
      desc: ['pc2', 'pc3', 'pc5', 'pc6', 'pc7', 'pc1', 'pc4'],
    },
  }

  function pagesFor(query) {
    const pages = []
    let cursor = null
    do {
      const page = f.list({ ...query, limit: '2', ...(cursor === null ? {} : { cursor }) })
      assert.equal(page.total, 7, `${query.sort}:${query.direction}`)
      assert.ok(page.items.length <= 2, `${query.sort}:${query.direction}`)
      pages.push(page)
      cursor = page.nextCursor
    } while (cursor)
    return pages
  }

  for (const [sort, directions] of Object.entries(expected)) {
    for (const [direction, ids] of Object.entries(directions)) {
      const label = `${sort}:${direction}`
      const pages = pagesFor({ sort, direction })
      assert.equal(pages.length, 4, label)
      assert.deepEqual(pages.map(page => page.items.map(row => row.id)), [
        ids.slice(0, 2), ids.slice(2, 4), ids.slice(4, 6), ids.slice(6),
      ], label)
      assert.ok(pages.slice(0, -1).every(page => typeof page.nextCursor === 'string'), label)
      assert.equal(pages.at(-1).nextCursor, null, label)
    }
  }

  const north = {
    os: { asc: ['pc1', 'pc2', 'pc5', 'pc3', 'pc4'], desc: ['pc3', 'pc4', 'pc5', 'pc1', 'pc2'] },
    group: { asc: ['pc3', 'pc4', 'pc5', 'pc1', 'pc2'], desc: ['pc1', 'pc2', 'pc5', 'pc3', 'pc4'] },
    status: { asc: ['pc1', 'pc4', 'pc2', 'pc3', 'pc5'], desc: ['pc2', 'pc3', 'pc5', 'pc1', 'pc4'] },
  }
  for (const [sort, directions] of Object.entries(north)) {
    for (const [direction, ids] of Object.entries(directions)) {
      const page = f.list({ sort, direction }, viewer)
      assert.equal(page.total, 5, `viewer:${sort}:${direction}`)
      assert.deepEqual(page.items.map(row => row.id), ids, `viewer:${sort}:${direction}`)
      assert.equal(page.items.some(row => row.site.id === 'south'), false, `viewer:${sort}:${direction}`)
    }
  }
  for (const [query, ids] of [
    [{ sort: 'status', direction: 'asc', os: 'windows' }, ['pc4', 'pc3']],
    [{ sort: 'os', direction: 'desc', site: 'south' }, ['pc6', 'pc7']],
    [{ sort: 'group', direction: 'desc', group: solo }, ['pc5']],
    [{ sort: 'status', direction: 'desc', site: 'north' }, ['pc2', 'pc3', 'pc5', 'pc1', 'pc4']],
  ]) {
    const page = f.list(query)
    assert.equal(page.total, ids.length)
    assert.deepEqual(page.items.map(row => row.id), ids)
  }

  const first = f.list({ sort: 'os', direction: 'asc', limit: '2' })
  assert.deepEqual(first.items.map(row => row.id), ['pc1', 'pc2'])
  assert.ok(first.nextCursor)
  assert.throws(() => f.list({ sort: 'group', direction: 'asc', limit: '2', cursor: first.nextCursor }), expired)
  assert.throws(() => f.list({ sort: 'status', direction: 'asc', limit: '2', cursor: first.nextCursor }), expired)
  assert.throws(() => f.list({ sort: 'os', direction: 'desc', limit: '2', cursor: first.nextCursor }), expired)
  const second = f.list({ sort: 'os', direction: 'asc', limit: '2', cursor: first.nextCursor })
  assert.deepEqual(second.items.map(row => row.id), ['pc5', 'pc3'])
})

test('attention summary rows expose stable installation generation without leaking viewer identity (#194)', t => {
  const pc1 = device(1)
  const pc2 = device(2)
  const south = { ...device(3, 'south'), generation: 7 }
  const f = fixture(t, [pc1, pc2, south])
  f.report(pc1, { version: '1.0.0' })
  f.report(pc2, { version: '1.0.0' })
  f.report(south, { version: '1.0.0' })

  const adminSummary = f.list({ attention: 'summary' })
  assert.equal(Object.hasOwn(adminSummary.items[0], 'generation'), true)
  assert.equal(typeof adminSummary.items[0].generation, 'number')
  assert.ok(adminSummary.items[0].generation > 0)
  const configured = new Map([pc1, pc2, south].map(item => [item.id, item.generation]))
  for (const [member, ids] of [[admin, ['pc1', 'pc2', 'pc3']], [viewer, ['pc1', 'pc2']]]) {
    const page = f.list({ attention: 'summary' }, member)
    assert.deepEqual(page.items.map(row => row.id), ids)
    for (const row of page.items) {
      assert.equal(Object.hasOwn(row, 'generation'), true, row.id)
      assert.equal(typeof row.generation, 'number', row.id)
      assert.ok(Number.isInteger(row.generation) && row.generation > 0, row.id)
      assert.equal(row.generation, configured.get(row.id), row.id)
    }
  }

  const viewed = f.list({ attention: 'summary' }, viewer)
  assert.equal(viewed.total, 2)
  assert.equal(viewed.items.some(row => row.site.id === 'south'), false)
  for (const row of viewed.items) {
    assert.equal(Object.hasOwn(row, 'editVersion'), false, row.id)
    assert.equal(Object.hasOwn(row, 'fingerprint'), false, row.id)
  }
  for (const { fingerprint } of [pc1, pc2, south]) {
    assert.equal(JSON.stringify(viewed).includes(fingerprint), false)
  }

  f.report(pc2, { sequence: 2, version: '2.0.0' })
  f.open({ versionTargets: { linux: '3.0.0' } })
  assert.deepEqual(f.list({ attention: 'summary' }).items.map(row => [row.id, row.generation]),
    [['pc1', 1], ['pc2', 1], ['pc3', 7]])
  assert.deepEqual(f.list({ attention: 'summary' }, viewer).items.map(row => [row.id, row.generation]),
    [['pc1', 1], ['pc2', 1]])

  const replaced = { ...pc1, generation: 2, fingerprint: device(9).fingerprint }
  f.open({ installations: [replaced, pc2, south] })
  f.report(replaced, { version: '1.0.0' })
  assert.deepEqual(f.list({ attention: 'summary' }).items.map(row => [row.id, row.generation]),
    [['pc1', 2], ['pc2', 1], ['pc3', 7]])
  const replacedViewer = f.list({ attention: 'summary' }, viewer)
  assert.deepEqual(replacedViewer.items.map(row => [row.id, row.generation]),
    [['pc1', 2], ['pc2', 1]])
  assert.equal(replacedViewer.total, 2)
  for (const row of replacedViewer.items) {
    assert.equal(Object.hasOwn(row, 'editVersion'), false, row.id)
    assert.equal(Object.hasOwn(row, 'fingerprint'), false, row.id)
  }
  assert.equal(JSON.stringify(replacedViewer).includes(replaced.fingerprint), false)
  assert.equal(JSON.stringify(replacedViewer).includes(pc1.fingerprint), false)

  for (const member of [admin, viewer]) {
    assert.equal(f.list({}, member).items.some(row => Object.hasOwn(row, 'generation')), false)
  }
})
