import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { createRegistry } from './registry.mjs'

const start = Date.parse('2026-01-01T00:00:00.123Z')
const interval = 180_000
const gap = interval + 1
const day = 86_400_000
const site = '서울 본사'
const admin = { id: 'admin', issuer: 'issuer', subject: 'admin', role: 'admin', label: 'Admin', sites: [] }
const viewer = { ...admin, id: 'viewer', subject: 'viewer', role: 'viewer', sites: [site] }
const missing = { status: 404, code: 'not-found' }
const iso = offset => new Date(start + offset).toISOString()

function fixture(t, entries = [['pc1', site]]) {
  t.mock.timers.enable({ apis: ['Date'], now: start })
  const directory = mkdtempSync(join(tmpdir(), 'rete-group-recoveries-'))
  const db = join(directory, 'fleet.sqlite')
  const devices = entries.map(([id, site], index) => ({
    id, site, name: 'Private device name', generation: 1,
    fingerprint: index.toString(16).padStart(64, '0'),
  }))
  const connections = []
  t.after(() => {
    for (const connection of connections.reverse()) connection.close()
    rmSync(directory, { recursive: true, force: true })
  })
  function open(options = {}) {
    const registry = createRegistry({
      db, devices, members: [admin, viewer], organization: { id: 'org', label: 'Organization' },
      sites: [site, 'other', 'empty'].map(id => ({ id, label: id })),
      ...options,
    })
    connections.push(registry)
    return registry
  }
  const registry = open()
  const observer = new DatabaseSync(db, { readOnly: true })
  connections.push(observer)
  const at = offset => t.mock.timers.setTime(start + offset)
  function report(device, sequence, target = registry) {
    const { id, generation, fingerprint } = device
    assert.deepEqual(target.report(fingerprint, { id, generation, sequence, os: 'linux', version: '1.0.0' }),
      { accepted: true })
  }
  function assign(id, group) {
    const { editVersion } = registry.detail(admin, id).device
    registry.assign(admin, { targets: [{ id, editVersion }], changes: { group } })
    return registry.detail(admin, id).device.group.id
  }
  return {
    registry, devices, open, at, report, assign,
    read: (params = {}, target = registry) => target.groupRecoveries(admin, new URLSearchParams({ site, ...params })),
    dataVersion: () => observer.prepare('PRAGMA data_version').get().data_version,
  }
}

function item(id, previous, first, confirmed = null, last = confirmed ?? first, generation = 1) {
  return {
    id, generation, lastReportAt: iso(last),
    recovery: {
      phase: confirmed === null ? 'observing' : 'confirmed',
      previousAt: iso(previous), firstAt: iso(first), confirmedAt: confirmed === null ? null : iso(confirmed),
    },
  }
}

test('recovery GET reads the current evidence without writes and applies both 180-second boundaries', t => {
  const f = fixture(t)
  const [pc] = f.devices
  f.report(pc, 1)
  f.at(interval)
  f.report(pc, 2)
  assert.deepEqual(f.read().items, [])

  const first = interval + gap
  f.at(first)
  f.report(pc, 3)
  const observing = item(pc.id, interval, first)
  assert.deepEqual(f.read().items, [observing])
  f.at(first - 1)
  assert.deepEqual(f.read().items, [])
  f.at(first + interval)
  assert.deepEqual(f.read().items, [observing])
  f.at(first + gap)
  assert.deepEqual(f.read().items, [])

  const confirmed = first + interval
  f.at(confirmed)
  f.report(pc, 4)
  f.at(confirmed + 1)
  f.report(pc, 5)
  const revision = f.registry.me(admin).scopeRevision
  const dataVersion = f.dataVersion()
  assert.deepEqual(f.read({ phase: 'confirmed', device: pc.id }), {
    scopeRevision: revision, asOf: iso(confirmed + 1), from: iso(confirmed + 1 - day),
    siteId: site, groupId: null, phase: 'confirmed', device: pc.id,
    counts: { observing: 0, confirmed: 1 }, items: [item(pc.id, interval, first, confirmed, confirmed + 1)],
  })
  assert.deepEqual(f.read({ phase: 'observing' }).counts, { observing: 0, confirmed: 1 })
  assert.deepEqual(f.read({ phase: 'observing' }).items, [])
  assert.equal(f.dataVersion(), dataVersion)

  f.at(confirmed + 1 + gap)
  f.report(pc, 6)
  assert.deepEqual(f.read().items, [item(pc.id, confirmed + 1, confirmed + 1 + gap)])
})

test('24-hour lower bound is strict while previousAt may predate it', t => {
  const f = fixture(t)
  const [pc] = f.devices
  f.report(pc, 1)
  f.at(gap)
  f.report(pc, 2)
  f.report(pc, 3)
  let sequence = 3
  for (let offset = gap + interval; offset < gap + day; offset += interval) {
    f.at(offset)
    f.report(pc, ++sequence)
  }
  f.at(gap + day - 1)
  assert.deepEqual(f.read().items, [item(pc.id, 0, gap, gap, gap + day - interval)])
  f.at(gap + day)
  assert.deepEqual(f.read().items, [])
})

test('group and device scope precede phase totals, ordering, and the 20-row cap', t => {
  const ids = ['pc00', 'PC01', ...Array.from({ length: 20 }, (_, index) =>
    `pc${String(index + 2).padStart(2, '0')}`)]
  const f = fixture(t, [...ids.toReversed().map(id => [id, site]), ['outside', 'other']])
  const outside = f.devices.at(-1)
  const newest = f.devices.find(device => device.id === ids[0])
  const confirmed = f.devices.find(device => device.id === ids[21])
  const group = f.assign(ids[0], 'Shared group')
  for (const id of ids.slice(1)) f.assign(id, 'Shared group')
  const otherGroup = f.assign(outside.id, 'Shared group')
  for (const device of f.devices) f.report(device, 1)
  f.at(gap)
  for (const device of f.devices) {
    if (device !== newest) f.report(device, 2)
  }
  f.report(confirmed, 3)
  f.at(gap + 1)
  f.report(newest, 2)

  const result = f.read({ group })
  assert.deepEqual(result.counts, { observing: 21, confirmed: 1 })
  assert.deepEqual(result.items, [
    item(ids[0], 0, gap + 1),
    ...ids.slice(1, 20).map(id => item(id, 0, gap)),
  ])
  assert.deepEqual(f.read({ group, device: ids[20] }).items, [item(ids[20], 0, gap)])
  assert.deepEqual(f.read({ group, device: ids[21], phase: 'observing' }).counts, { observing: 0, confirmed: 1 })
  assert.deepEqual(f.read({ group, phase: 'confirmed' }).items, [item(ids[21], 0, gap, gap)])
  assert.deepEqual(f.read({ group, device: outside.id }).counts, { observing: 0, confirmed: 0 })
  assert.deepEqual(f.read({ group, device: outside.id }).items, [])
  assert.throws(() => f.read({ group: otherGroup, device: 'missing' }), missing)
})

test('group movement, suspension, outage and replacement respect current scope and binding', t => {
  const f = fixture(t, [['pc1', site], ['pc2', site]])
  const [pc, unassigned] = f.devices
  const originalGroup = f.assign(pc.id, 'Original')
  for (const device of f.devices) f.report(device, 1)
  f.at(gap)
  for (const device of f.devices) f.report(device, 2)
  assert.deepEqual(f.read().items, [item(pc.id, 0, gap), item(unassigned.id, 0, gap)])
  assert.deepEqual(f.read({ group: originalGroup }).items, [item(pc.id, 0, gap)])
  const destination = f.assign(pc.id, 'Destination')
  assert.throws(() => f.read({ group: originalGroup }), missing)
  assert.deepEqual(f.read({ group: destination }).items, [item(pc.id, 0, gap)])
  const { revision } = f.registry.detail(admin, pc.id).device.reportControl
  f.registry.controlReport(admin, pc.id, { action: 'suspend', revision })
  assert.deepEqual(f.read({ group: destination }).items, [])
  assert.deepEqual(f.read().items, [item(unassigned.id, 0, gap)])

  const replacement = { ...unassigned, generation: 2, fingerprint: 'f'.repeat(64) }
  const current = f.open({ devices: [pc, replacement] })
  assert.deepEqual(f.read({}, current).items, [])
  f.report(replacement, 1, current)
  f.at(2 * gap)
  f.report(replacement, 2, current)
  assert.deepEqual(f.read({}, current).items, [item(replacement.id, gap, 2 * gap, null, 2 * gap, 2)])
  const outage = f.open({
    devices: [pc, replacement],
    collectionOutages: [{ site, lastConfirmedAt: iso(2 * gap) }],
  })
  assert.deepEqual(f.read({}, outage).items, [])
  assert.deepEqual(f.read({}, current).items, [])
})

test('collection opt-in adds only site-local outage metadata and preserves the legacy response', t => {
  const f = fixture(t, [['pc1', site], ['outside', 'other']])
  const [pc, outside] = f.devices
  const group = f.assign(pc.id, 'Private group')
  const otherGroup = f.assign(outside.id, 'Private group')
  for (const device of f.devices) f.report(device, 1)
  f.at(gap)
  for (const device of f.devices) f.report(device, 2)
  f.report(pc, 3)

  const legacy = f.read({ group })
  assert.equal(Object.hasOwn(legacy, 'collectionOutage'), false)
  assert.deepEqual(legacy.counts, { observing: 0, confirmed: 1 })
  assert.deepEqual(legacy.items, [item(pc.id, 0, gap, gap)])
  assert.deepEqual(f.read({ group, collection: '1' }), { ...legacy, collectionOutage: null })

  const outage = f.open({
    collectionOutages: [{ site, lastConfirmedAt: iso(gap) }, { site: 'empty', lastConfirmedAt: null }],
  })
  const emptyResult = { counts: { observing: 0, confirmed: 0 }, items: [] }
  const legacyOutage = f.read({ group }, outage)
  assert.equal(Object.hasOwn(legacyOutage, 'collectionOutage'), false)
  assert.deepEqual(legacyOutage.counts, emptyResult.counts)
  assert.deepEqual(legacyOutage.items, emptyResult.items)
  const collectionOutage = { lastConfirmedAt: iso(gap) }
  assert.deepEqual(f.read({ group, collection: '1' }, outage), { ...legacyOutage, collectionOutage })
  for (const device of ['missing', outside.id]) {
    assert.deepEqual(f.read({ group, device, phase: 'confirmed', collection: '1' }, outage), {
      ...legacyOutage, ...emptyResult, device, phase: 'confirmed', collectionOutage,
    })
  }
  assert.deepEqual(f.read({ site: 'empty', collection: '1' }, outage), {
    ...f.read({ site: 'empty' }, outage), ...emptyResult, collectionOutage: { lastConfirmedAt: null },
  })
  assert.deepEqual(f.read({ site: 'other', group: otherGroup, collection: '1' }, outage), {
    ...f.read({ site: 'other', group: otherGroup }, outage), collectionOutage: null,
  })
  assert.throws(() => f.read({ group: otherGroup, collection: '1' }, outage), missing)
  assert.throws(() => f.read({ site: 'missing', collection: '1' }, outage), missing)
})

test('all three group reads preserve Unicode site IDs and recovery validates scope and query', t => {
  const f = fixture(t)
  const group = f.assign('pc1', 'Private group')
  const params = new URLSearchParams({ site, group })
  for (const method of ['groupHealth', 'groupChanges', 'groupRecoveries']) {
    const result = f.registry[method](admin, params)
    assert.equal(result.siteId, site)
    assert.equal(result.groupId, group)
    assert.throws(() => f.registry[method](admin, new URLSearchParams({ site: ` ${site}` })), missing)
  }
  assert.deepEqual(f.read({ group }).items, [])
  assert.throws(() => f.read({ site: 'missing' }), missing)
  assert.throws(() => f.registry.groupRecoveries(null, params), { status: 401, code: 'unauthenticated' })
  assert.throws(() => f.registry.groupRecoveries({ ...viewer, role: 'admin' }, params),
    { status: 403, code: 'forbidden' })
  assert.throws(() => f.registry.groupRecoveries({ ...admin, subject: 'changed' }, params),
    { status: 403, code: 'no-membership' })
  const collectionParams = new URLSearchParams({ site, group, collection: '1' })
  assert.throws(() => f.registry.groupRecoveries(null, collectionParams), { status: 401, code: 'unauthenticated' })
  assert.throws(() => f.registry.groupRecoveries(viewer, collectionParams), { status: 403, code: 'forbidden' })
  for (const query of [
    '', 'site=', 'site=++', 'site=a%0A', 'site=a!', `site=${'한'.repeat(65)}`, 'site=a&site=b', 'site=a&extra=x',
    'site=a&group=', 'site=a&group=abc', `site=a&group=${'A'.repeat(64)}`, `site=a&group=${group}&group=${group}`,
    'site=a&phase=', 'site=a&phase=Confirmed', 'site=a&phase=observing&phase=confirmed',
    'site=a&device=', 'site=a&device=pc%2F1', 'site=a&device=pc1&device=pc2',
    'site=a&collection=', 'site=a&collection=0', 'site=a&collection=true', 'site=a&collection=1+',
    'site=a&collection=1&collection=1', 'site=a&collection=1&collection=0',
  ]) {
    assert.throws(() => f.registry.groupRecoveries(admin, new URLSearchParams(query)),
      { status: 400, code: 'invalid-query' })
  }
})
