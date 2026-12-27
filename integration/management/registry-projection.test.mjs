import assert from 'node:assert/strict'
import { StatementSync } from 'node:sqlite'
import test from 'node:test'
import { createRegistry } from './registry.mjs'

const admin = { id: 'admin', role: 'admin', label: 'Admin', issuer: 'issuer', subject: 'a', sites: [] }
const viewer = { id: 'viewer', role: 'viewer', label: 'Viewer', issuer: 'issuer', subject: 'v', sites: ['s1'] }
const emptyViewer = { ...viewer, id: 'empty', subject: 'e', sites: [] }

function setup(t) {
  const registry = createRegistry({
    db: ':memory:',
    organization: { id: 'org', label: 'Organization' },
    sites: [{ id: 's1', label: 'Seoul' }, { id: 's2', label: 'Busan' }],
    members: [admin, viewer, emptyViewer],
    devices: ['s1', 's1', 's1', 's2'].map((site, index) => ({
      id: `pc${index + 1}`, name: `PC ${index + 1}`, site, generation: 1,
      fingerprint: index.toString(16).repeat(64),
    })),
  })
  t.after(() => registry.close())
  return registry
}

function assign(registry, id, changes) {
  const { editVersion } = registry.detail(admin, id).device
  assert.deepEqual(registry.assign(admin, { targets: [{ id, editVersion }], changes }), { updated: 1 })
}

test('list and detail share assignment projections within the member scope', t => {
  const registry = setup(t)
  assign(registry, 'pc1', { alias: 'Front desk', group: 'Support', owner: 'Kim' })
  assign(registry, 'pc2', { group: 'Support' })
  assign(registry, 'pc4', { alias: 'Private', group: 'Support', owner: 'Park' })

  for (const [member, ids] of [[admin, ['pc1', 'pc2', 'pc3', 'pc4']], [viewer, ['pc1', 'pc2', 'pc3']]]) {
    const { items } = registry.list(member, new URLSearchParams())
    assert.deepEqual(items.map(row => row.id), ids)
    for (const row of items) {
      const device = registry.detail(member, row.id).device
      const { collectionOutage, profile, capabilities, lastError, history, recentReports, enrollment, reportControl,
        reportWatchSupported, ...detailRow } = device
      if (member === admin) assert.equal(reportWatchSupported, true)
      else assert.equal(Object.hasOwn(device, 'reportWatchSupported'), false)
      assert.equal(Object.hasOwn(row, 'reportWatchSupported'), false)
      assert.deepEqual(recentReports, [])
      assert.equal(enrollment?.generation, member === admin ? 1 : undefined)
      assert.equal(reportControl?.suspended, member === admin ? false : undefined)
      assert.equal(Object.hasOwn(device, 'versionSource'), false)
      assert.deepEqual(row, { ...detailRow, versionSource: 'unreported' })
      assert.equal(Object.hasOwn(row, 'editVersion'), member === admin)
      assert.equal(history.kind, member === admin ? 'observed' : 'missing')
    }
  }
  const { items } = registry.list(viewer, new URLSearchParams())
  assert.equal(items[0].alias, 'Front desk')
  assert.equal(items[0].owner, 'Kim')
  assert.equal(items[2].group, null)
  assert.deepEqual(registry.me(viewer).scope.groups, [items[0].group])
  const allGroups = registry.me(admin).scope.groups
  assert.deepEqual(allGroups.map(group => group.siteId), ['s1', 's2'])
  assert.notEqual(allGroups[0].id, allGroups[1].id)
  assert.equal(registry.list(viewer, new URLSearchParams({ group: allGroups[1].id })).total, 0)
  assert.throws(() => registry.detail(viewer, 'pc4'), { status: 404, code: 'not-found' })
  assert.deepEqual(registry.me(emptyViewer).scope.groups, [])
  assert.deepEqual(registry.list(emptyViewer, new URLSearchParams()).items, [])
})

test('assignment updates invalidate cursors only when their scoped projection changes', t => {
  const registry = setup(t)
  const read = (member, cursor) => registry.list(member,
    new URLSearchParams(cursor ? { limit: '1', cursor } : { limit: '1' }))
  const viewerCursor = read(viewer).nextCursor
  const adminCursor = read(admin).nextCursor
  const expired = { status: 400, code: 'cursor-expired' }
  assert.ok(viewerCursor && adminCursor)

  assign(registry, 'pc4', { owner: 'Outside scope' })
  assert.equal(read(viewer, viewerCursor).items[0].id, 'pc2')
  assert.throws(() => read(admin, adminCursor), expired)

  assign(registry, 'pc2', { group: 'In scope' })
  assert.throws(() => read(viewer, viewerCursor), expired)
})

test('list and me each read assignment metadata in one SQL statement', t => {
  const registry = setup(t)
  const reads = []
  const controlReads = []
  for (const method of ['all', 'get']) {
    const original = StatementSync.prototype[method]
    t.mock.method(StatementSync.prototype, method, function (...args) {
      if (/\bFROM assignment\b/i.test(this.sourceSQL)) reads.push({ method, args })
      if (/\breport_control\b/i.test(this.sourceSQL)) controlReads.push(method)
      return Reflect.apply(original, this, args)
    })
  }

  for (const read of [
    () => registry.list(viewer, new URLSearchParams()),
    () => registry.me(viewer),
  ]) {
    reads.length = 0
    controlReads.length = 0
    read()
    assert.equal(reads.length, 1)
    assert.equal(reads[0].method, 'all')
    assert.deepEqual(JSON.parse(reads[0].args[0]).sort(), ['pc1', 'pc2', 'pc3'])
    assert.deepEqual(controlReads, ['all'])
  }
})
