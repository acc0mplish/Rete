import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createRegistry } from './registry.mjs'

const version = JSON.parse(readFileSync(new URL('../../client/package.json', import.meta.url))).version
const issuer = 'https://localhost:9445'
const admin = { id: 'admin', role: 'admin', label: 'Admin', issuer, subject: 'a', sites: ['s1'] }
const viewer = { id: 'viewer', role: 'viewer', label: 'Viewer', issuer, subject: 'v', sites: ['s1'] }
const device = (id, site, cert, generation = 1) => ({
  id, site, fingerprint: cert.repeat(64), generation, name: 'Office',
})

function config(t, devices) {
  const directory = mkdtempSync(join(tmpdir(), 'rete-registry-'))
  t.after(() => rmSync(directory, { force: true, recursive: true }))
  return {
    db: join(directory, 'fleet.sqlite'),
    organization: { id: 'a', label: 'Organization' },
    sites: [{ id: 's1', label: 'Seoul' }, { id: 's2', label: 'Busan' }],
    members: [admin, viewer],
    devices,
  }
}

function report(device, sequence = 1) {
  return { id: device.id, generation: device.generation, sequence, os: 'linux', version }
}

function list(registry, member = admin, params = {}) {
  return registry.list(member, new URLSearchParams(params))
}

test('planned assets are counted separately within exact site and search scopes', t => {
  const first = device('pc1', 's1', 'a')
  const registry = createRegistry({
    ...config(t, [first, device('pc2', 's1', 'b')]),
    plannedAssets: [
      { id: 'plan-a', site: 's1', name: 'Office' },
      { id: 'plan-b', site: 's1', name: 'Office' },
      { id: 'plan-c', site: 's2', name: 'Équipe' },
    ],
  })
  t.after(() => registry.close())

  assert.equal(list(registry).planned, 3)
  const page = list(registry, viewer, { limit: '1', q: ' OFFICE ' })
  assert.equal(page.planned, 2)
  assert.equal(page.total, 2)
  assert.deepEqual(page.items.map(row => row.id), ['pc1'])
  assert.equal(page.counts['never-reported'], 2)
  const next = list(registry, viewer, { limit: '1', q: ' OFFICE ', cursor: page.nextCursor })
  assert.equal(next.planned, 2)
  assert.deepEqual(next.items.map(row => row.id), ['pc2'])
  assert.equal(list(registry, admin, { site: 's2', q: 'e\u0301QUIPE' }).planned, 1)
  assert.equal(list(registry, admin, { site: 'S2' }).planned, 0)
  assert.equal(list(registry, { ...viewer, sites: ['s2'] }, { site: 's2' }).planned, 0)
  assert.equal(list(registry, viewer, { q: 'plan-c' }).planned, 0)
  assert.equal(list(registry, viewer, { q: 'PLAN-A' }).planned, 1)
  assert.equal(list(registry, viewer, { q: 'missing' }).planned, 0)
  for (const params of [{ group: 'g1' }, { os: 'unknown' }, { os: 'linux' }]) {
    assert.equal(list(registry, viewer, params).planned, 0)
  }
  const filtered = list(registry, viewer, { status: 'normal' })
  assert.equal(filtered.planned, 2)
  assert.equal(filtered.total, 0)
  for (const id of ['plan-a', 'missing']) {
    assert.throws(() => registry.detail(admin, id), { status: 404, code: 'not-found' })
    assert.throws(() => registry.report(first.fingerprint, { ...report(first), id }),
      { status: 403, code: 'forbidden' })
  }
  assert.deepEqual(registry.report(first.fingerprint, report(first)), { accepted: true })
  assert.equal(list(registry, viewer).planned, 2)
})

test('planned IDs cannot reuse active or retired installation IDs', t => {
  const first = device('pc1', 's1', 'a')
  const settings = config(t, [first])
  const plannedAssets = [{ id: first.id, site: first.site, name: first.name }]
  const invalid = { status: 400, code: 'invalid-planned-assets' }
  assert.throws(() => createRegistry({ ...settings, plannedAssets }), invalid)
  createRegistry(settings).close()
  const withoutDevice = { ...settings, devices: [] }
  assert.throws(() => createRegistry({ ...withoutDevice, plannedAssets }), invalid)
  createRegistry(withoutDevice).close()
  assert.throws(() => createRegistry({ ...withoutDevice, plannedAssets }), invalid)
})

test('configured bindings survive restart and rejected reports preserve the last receipt', t => {
  const first = device('pc1', 's1', 'a')
  const settings = config(t, [first])
  let registry = createRegistry(settings)
  t.after(() => registry?.close())
  const initial = registry.detail(admin, first.id).device
  assert.equal(initial.os, 'unknown')
  assert.equal(initial.version, '미보고')
  assert.equal(initial.lastReportAt, null)
  assert.equal(initial.reportState, 'never-reported')
  assert.deepEqual(initial.history.value, [])
  assert.deepEqual(registry.report(first.fingerprint, report(first, 4)), { accepted: true })
  const recorded = registry.detail(admin, first.id).device
  assert.equal(recorded.version, version)
  assert.match(recorded.lastReportAt, /^\d{4}-.*Z$/)
  assert.equal(recorded.reportState, 'normal')

  registry.close()
  registry = null
  registry = createRegistry(settings)
  for (const sequence of [1, 4]) {
    assert.throws(() => registry.report(first.fingerprint, report(first, sequence)), { status: 409 })
  }
  assert.throws(() => registry.report('b'.repeat(64), report(first, 5)), { status: 403 })
  assert.throws(() => registry.report(first.fingerprint, { ...report(first, 5), generation: 2 }), { status: 403 })
  const { history, editVersion, reportControl, ...afterRestart } = registry.detail(admin, first.id).device
  const { history: oldHistory, editVersion: oldVersion, reportControl: oldControl, ...beforeRestart } = recorded
  const { revision, ...controlFields } = reportControl
  const { revision: oldRevision, ...oldControlFields } = oldControl
  assert.match(oldRevision, /^[a-f0-9]{64}$/)
  assert.match(revision, /^[a-f0-9]{64}$/)
  assert.notEqual(revision, oldRevision)
  assert.deepEqual(controlFields, oldControlFields)
  assert.deepEqual(afterRestart, beforeRestart)
  assert.deepEqual(history.value, oldHistory.value)
  assert.notEqual(editVersion, oldVersion)
  assert.deepEqual(registry.report(first.fingerprint, report(first, 5)), { accepted: true })
})

test('retirement and generation changes preserve certificate history and reset receipt state', t => {
  const first = device('pc1', 's1', 'a')
  const second = device('pc1', 's1', 'b', 2)
  const other = device('pc2', 's1', 'a')
  const settings = config(t, [first])
  let registry = createRegistry(settings)
  registry.report(first.fingerprint, report(first, 14))
  registry.close()

  assert.throws(() => createRegistry({ ...settings, devices: [device('pc1', 's1', 'c')] }), { status: 400 })
  assert.throws(() => createRegistry({ ...settings, devices: [first, other] }), { status: 400 })
  assert.throws(() => createRegistry({ ...settings, organization: { id: 'different' } }), { status: 400 })

  registry = createRegistry({ ...settings, devices: [] })
  assert.equal(list(registry).total, 0)
  assert.throws(() => registry.detail(admin, first.id), { status: 404, code: 'not-found' })
  assert.throws(() => registry.report(first.fingerprint, report(first, 15)), { status: 403 })
  registry.close()

  for (const rejected of [first, other, device('pc1', 's1', 'c'), device('pc1', 's1', 'a', 2)]) {
    assert.throws(() => createRegistry({ ...settings, devices: [rejected] }), { status: 400 })
  }
  registry = createRegistry({ ...settings, devices: [second] })
  assert.equal(registry.detail(admin, second.id).device.lastReportAt, null)
  assert.throws(() => registry.report(first.fingerprint, report(first, 15)), { status: 403 })
  assert.deepEqual(registry.report(second.fingerprint, report(second)), { accepted: true })
  registry.close()

  assert.throws(() => createRegistry(settings), { status: 400 })
  assert.throws(() => createRegistry({ ...settings, devices: [device('pc1', 's1', 'a', 3)] }), { status: 400 })
})

test('scope precedes tallies, status filtering and pagination', t => {
  const a = device('a', 's1', 'a')
  const b = device('b', 's1', 'b')
  const hidden = device('c', 's2', 'c')
  const registry = createRegistry(config(t, [hidden, b, a]))
  t.after(() => registry.close())
  const widened = { ...viewer, role: 'admin', sites: ['s1', 's2'] }
  assert.deepEqual(registry.me(widened), registry.me(viewer))
  assert.throws(() => registry.me({ ...viewer, subject: 'other' }), { status: 403 })
  assert.notEqual(registry.me(admin).scopeRevision, registry.me(viewer).scopeRevision)
  const first = list(registry, viewer, { limit: '1', direction: 'desc' })
  assert.deepEqual(first.items.map(row => row.id), ['a'])
  assert.equal(first.counts['never-reported'], 2)
  assert.equal(first.total, 2)
  assert.equal(first.planned, 0)
  assert.throws(() => registry.detail(viewer, hidden.id), { status: 404, code: 'not-found' })
  assert.throws(() => registry.detail(viewer, 'absent'), { status: 404, code: 'not-found' })
  assert.equal(list(registry, viewer, { site: 's2' }).counts['never-reported'], 0)
  assert.equal(list(registry, viewer, { q: 'unmatched' }).total, 0)
  assert.equal(list(registry, viewer, { group: 'g1' }).total, 0)
  assert.equal(list(registry, viewer, { os: 'unknown' }).total, 2)
  assert.equal(list(registry, viewer, { os: 'linux' }).total, 0)

  registry.report(hidden.fingerprint, report(hidden))
  const next = list(registry, viewer, { limit: '1', direction: 'desc', cursor: first.nextCursor })
  assert.deepEqual(next.items.map(row => row.id), ['b'])
  assert.equal(next.asOf, first.asOf)
  assert.equal(next.nextCursor, null)

  registry.report(a.fingerprint, report(a))
  const filtered = list(registry, viewer, { status: 'normal' })
  assert.equal(filtered.counts['normal'], 1)
  assert.equal(filtered.counts['never-reported'], 1)
  assert.equal(filtered.total, 1)
  assert.deepEqual(filtered.items.map(row => row.id), ['a'])
  assert.equal(list(registry).total, 3)
})

test('version search matches partial releases case-insensitively within member scope', t => {
  const visible = device('pc1', 's1', 'a')
  const hidden = device('pc2', 's2', 'b')
  const registry = createRegistry(config(t, [visible, hidden, device('pc3', 's1', 'c')]))
  t.after(() => registry.close())
  for (const pc of [visible, hidden]) {
    registry.report(pc.fingerprint, { ...report(pc), version: '1.2.3-RC.1' })
  }
  const page = list(registry, viewer, { q: ' 2.3-rc ' })
  assert.deepEqual(page.items.map(row => row.id), [visible.id])
  assert.equal(page.counts.normal, 1)
  assert.equal(page.total, 1)
})

test('Korean and dotted site filters respect configured access', t => {
  const a = device('pc1', '서울', 'a')
  const b = device('pc2', 'east.office', 'b')
  const registry = createRegistry({
    ...config(t, [a, b]),
    sites: [a, b].map(({ site }) => ({ id: site, label: site })),
    members: [{ ...admin, sites: [a.site, b.site] }, { ...viewer, sites: [a.site] }],
  })
  t.after(() => registry.close())
  assert.deepEqual(list(registry, viewer, { site: a.site }).items.map(row => row.id), [a.id])
  assert.deepEqual(list(registry, admin, { site: b.site }).items.map(row => row.id), [b.id])
  const hidden = list(registry, viewer, { site: b.site })
  assert.equal(hidden.total, 0)
  assert.equal(hidden.counts['never-reported'], 0)
  assert.throws(() => list(registry, viewer, { site: '' }), { status: 400, code: 'invalid-query' })
})

test('cursors reject changed filters, members, scoped receipts, tampering and restart', t => {
  const a = device('a', 's1', 'a')
  const b = device('b', 's1', 'b')
  const settings = config(t, [a, b])
  let registry = createRegistry(settings)
  const first = list(registry, viewer, { limit: '1' })
  const cursor = first.nextCursor
  const expired = { status: 400, code: 'cursor-expired' }
  assert.throws(() => list(registry, admin, { limit: '1', cursor }), expired)
  assert.throws(() => list(registry, viewer, { limit: '1', cursor, q: 'Office' }), expired)
  assert.throws(() => list(registry, viewer, { limit: '2', cursor }), expired)
  const modified = (cursor[0] === 'A' ? 'B' : 'A') + cursor.slice(1)
  assert.throws(() => list(registry, viewer, { limit: '1', cursor: modified }), expired)
  registry.report(a.fingerprint, report(a))
  assert.throws(() => list(registry, viewer, { limit: '1', cursor }), expired)
  const afterReport = list(registry, viewer, { limit: '1' })
  registry.close()

  registry = createRegistry(settings)
  t.after(() => registry.close())
  assert.notEqual(registry.me(viewer).scopeRevision, afterReport.scopeRevision)
  assert.throws(() => list(registry, viewer, { limit: '1', cursor: afterReport.nextCursor }), expired)
})

test('unknown fields and invalid input cannot create a receipt', t => {
  const first = device('pc1', 's1', 'a')
  const registry = createRegistry(config(t, [first]))
  t.after(() => registry.close())
  const body = report(first)
  for (const invalid of [
    null, [], { ...body, site: 's2' }, { ...body, member: admin },
    { ...body, lastReportAt: new Date().toISOString() }, { ...body, os: 'unknown' },
    { ...body, os: 'freebsd' }, { ...body, sequence: 0 },
    { ...body, sequence: Number.MAX_SAFE_INTEGER + 1 }, { ...body, sequence: '1' },
    { ...body, version: '1.0.0-01' }, { ...body, version: '1.0.0\n' },
    { ...body, id: 'pc.1' }, { ...body, generation: 1.1 },
  ]) {
    assert.throws(() => registry.report(first.fingerprint, invalid), { status: 400 })
  }
  assert.equal(registry.detail(admin, first.id).device.lastReportAt, null)
  for (const query of ['limit=101', 'limit=0', 'limit=1e1', 'q=a&q=b', 'unexpected=1', 'sort=id', 'os=freebsd']) {
    assert.throws(() => registry.list(admin, new URLSearchParams(query)), { status: 400, code: 'invalid-query' })
  }
})

function target(registry, id) {
  return { id, editVersion: registry.detail(admin, id).device.editVersion }
}

test('assignments enforce server membership, scope, normalized filters and atomic staleness', t => {
  const first = device('pc1', 's1', 'a')
  const registry = createRegistry(config(t, [first, device('pc2', 's2', 'b'), device('pc3', 's1', 'c')]))
  t.after(() => registry.close())
  const pc1 = target(registry, 'pc1')
  const pc2 = target(registry, 'pc2')
  const pc3 = target(registry, 'pc3')
  const changes = { group: '  운영  ', owner: '담당자' }
  const batch = { targets: [pc1, pc3], changes }
  assert.throws(() => registry.assign(null, batch), { status: 401 })
  assert.throws(() => registry.assign({ ...viewer, role: 'admin' }, batch), { status: 403 })
  assert.throws(() => registry.assign({ ...admin, subject: 'wrong' }, batch), { status: 403 })
  assert.throws(() => registry.assign(admin, { targets: [pc1, pc2], changes }), { status: 400 })
  for (const invalid of [
    { ...batch, targets: [pc1, pc1] },
    { ...batch, changes: { alias: '공용' } },
    { ...batch, changes: {} },
    { ...batch, changes: { site: 's2' } },
    { ...batch, changes: { group: 'a\nb' } },
  ]) assert.throws(() => registry.assign(admin, invalid), { status: 400 })
  registry.report(first.fingerprint, report(first))
  assert.deepEqual(target(registry, 'pc1'), pc1)
  assert.deepEqual(registry.assign(admin, { targets: [pc3], changes: { owner: '기존 변경' } }), { updated: 1 })
  assert.throws(() => registry.assign(admin, batch), { status: 409, code: 'stale-assignment' })
  const unchanged = registry.detail(admin, 'pc1').device
  assert.equal(unchanged.editVersion, pc1.editVersion)
  assert.equal(unchanged.owner, null)
  assert.equal(unchanged.group, null)
  assert.deepEqual(unchanged.history.value, [])
  assert.deepEqual(registry.assign(admin, { ...batch, targets: [pc1, target(registry, 'pc3')] }), { updated: 2 })
  assert.deepEqual(registry.assign(admin, { targets: [pc2], changes }), { updated: 1 })
  const fresh = target(registry, 'pc1')
  assert.deepEqual(registry.assign(admin, { targets: [fresh], changes }), { updated: 0 })
  assert.deepEqual(target(registry, 'pc1'), fresh)
  assert.deepEqual(registry.assign(admin, { targets: [fresh], changes: { alias: ' e\u0301 ' } }), { updated: 1 })
  assert.equal(list(registry, viewer, { q: 'e\u0301' }).items[0].alias, 'é')
  const groups = registry.me(admin).scope.groups
  assert.equal(groups.length, 2)
  assert.notEqual(groups[0].id, groups[1].id)
  const [visible] = registry.me(viewer).scope.groups
  const hidden = groups.find(group => group.siteId === 's2')
  assert.equal(visible.label, '운영')
  assert.equal(list(registry, viewer, { group: visible.id, q: '담당자' }).total, 2)
  assert.equal(list(registry, viewer, { group: hidden.id }).total, 0)
  assert.equal(list(registry, viewer).items[0].editVersion, undefined)
  assert.equal(registry.detail(viewer, 'pc1').device.history.reason, 'forbidden')
  assert.throws(() => registry.detail(viewer, 'pc2'), { status: 404 })
})

test('assignment persistence survives restart and resets across site or enrollment changes', t => {
  const first = device('pc1', 's1', 'a')
  const settings = config(t, [first])
  let registry = createRegistry(settings)
  t.after(() => registry.close())
  function reopen(devices) {
    registry.close()
    registry = createRegistry({ ...settings, devices })
  }
  function assign(changes) {
    return registry.assign(admin, { targets: [target(registry, first.id)], changes })
  }
  assign({ alias: '본사', group: '운영', owner: '담당' })
  for (let i = 0; i < 22; i++) assign({ owner: `담당 ${i}` })
  const saved = registry.detail(admin, first.id).device
  assert.equal(saved.history.value.length, 20)
  assert.deepEqual(saved.history.value[0], {
    receivedAt: saved.history.value[0].receivedAt, summary: 'admin · 담당자 변경',
  })
  reopen([first])
  const persisted = registry.detail(admin, first.id).device
  assert.equal(persisted.alias, '본사')
  assert.deepEqual(persisted.group, saved.group)
  assert.equal(persisted.owner, '담당 21')
  assert.deepEqual(persisted.history.value, saved.history.value)
  assert.throws(() => registry.assign(admin, {
    targets: [{ id: first.id, editVersion: saved.editVersion }], changes: { owner: null },
  }), { status: 409 })
  assert.deepEqual(assign({ owner: null }), { updated: 1 })
  assert.equal(registry.detail(admin, first.id).device.owner, null)
  assert.equal(registry.detail(admin, first.id).device.alias, '본사')
  reopen([{ ...first, site: 's2' }])
  assign({ group: '부산' })
  reopen([first])
  function assertEmpty() {
    const current = registry.detail(admin, first.id).device
    assert.equal(current.alias, null)
    assert.equal(current.owner, null)
    assert.equal(current.group, null)
    assert.deepEqual(current.history.value, [])
    assert.deepEqual(registry.me(admin).scope.groups, [])
  }
  assertEmpty()
  assign({ group: '회수 전' })
  const retired = target(registry, first.id)
  reopen([])
  assert.throws(() => registry.assign(admin, { targets: [retired], changes: { group: null } }), { status: 404 })
  reopen([device(first.id, first.site, 'd', 2)])
  assertEmpty()
})
