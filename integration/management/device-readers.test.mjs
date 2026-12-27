import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { createRegistry } from './registry.mjs'
import { actorHash } from './registry/receipts.mjs'

const admin = { id: 'admin', label: 'Admin', role: 'admin', issuer: 'issuer', subject: 'admin', sites: [] }
const otherAdmin = { ...admin, id: 'other-admin', subject: 'other-admin', sites: ['s2'] }
const viewer = { ...admin, id: 'viewer', subject: 'viewer', role: 'viewer', sites: ['s1', 's2'] }
const unassigned = { ...viewer, id: 'unassigned', subject: 'unassigned', sites: [] }
const remote = { ...viewer, id: 'remote', subject: 'remote', sites: ['s2'] }
const device = { id: 'PC_1', name: 'Fixture device', site: 's1', generation: 1, fingerprint: 'a'.repeat(64) }
const sibling = { ...device, id: 'PC_2', fingerprint: 'b'.repeat(64) }
const across = { ...device, id: 'PC_3', site: 's2', fingerprint: 'c'.repeat(64) }
const target = { device: device.id, site: device.site, generation: device.generation }
const missing = { status: 404, code: 'not-found' }
const expired = { status: 400, code: 'cursor-expired' }

function fixture(t, members = [viewer, unassigned, remote, otherAdmin, admin]) {
  const directory = mkdtempSync(join(tmpdir(), 'rete-device-readers-'))
  const db = join(directory, 'registry.sqlite')
  const inspect = new DatabaseSync(db)
  let registry
  t.after(() => {
    registry?.close()
    inspect.close()
    rmSync(directory, { recursive: true, force: true })
  })
  function open(devices) {
    registry?.close()
    registry = undefined
    registry = createRegistry({
      db, devices, members,
      sites: [{ id: 's1', label: 'Seoul' }, { id: 's2', label: 'Busan' }],
      organization: { id: 'org', label: 'Organization' },
    })
  }
  open([device, sibling, across])
  return {
    open, inspect,
    read: (query = target, actor = admin) => registry.memberScopes(actor, new URLSearchParams(query)),
    audit: () => inspect.prepare('SELECT * FROM member_scope_read_audit ORDER BY rowid').all()
      .map(row => ({ ...row })),
  }
}

test('device readers use configured administrator access and disclose only the selected viewer assignment', t => {
  const now = '2026-01-01T00:00:00.000Z'
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse(now) })
  const { read, audit } = fixture(t)
  const page = read()
  assert.equal(page.device, device.id)
  assert.equal(page.generation, device.generation)
  assert.equal(page.siteId, device.site)
  assert.deepEqual(page.counts, { admin: 2, viewer: 1 })
  assert.deepEqual(page.items, [
    { id: admin.id, label: admin.label, role: 'admin', siteIds: null },
    { id: otherAdmin.id, label: otherAdmin.label, role: 'admin', siteIds: null },
    { id: viewer.id, label: viewer.label, role: 'viewer', siteIds: ['s1'] },
  ])
  assert.deepEqual(read({ ...target, role: 'viewer', member: viewer.id }).items, [page.items[2]])
  assert.deepEqual(read({ ...target, member: unassigned.id }).items, [])
  assert.deepEqual(audit(), [3, 1, 0].map(returned_count => ({
    organization_id: 'org', actor_hash: actorHash(admin), recorded_at: now, returned_count,
  })))
  assert.throws(() => read(target, { ...viewer, role: 'admin' }), { status: 403, code: 'forbidden' })
  assert.throws(() => read(target, { ...admin, subject: 'unknown' }), { status: 403, code: 'no-membership' })
  assert.throws(() => read(target, null), { status: 401, code: 'unauthenticated' })
  assert.equal(audit().length, 3)
})

test('device readers recheck active approved installation, site, generation and fingerprint', t => {
  const { read, open, inspect, audit } = fixture(t)
  for (const query of [
    { ...target, device: 'unknown' },
    { ...target, site: 's2' },
    { ...target, generation: 2 },
  ]) {
    assert.throws(() => read(query), missing)
  }
  inspect.prepare('UPDATE installation SET fingerprint = ? WHERE id = ?').run('d'.repeat(64), device.id)
  assert.throws(() => read(), missing)
  inspect.prepare('UPDATE installation SET fingerprint = ? WHERE id = ?').run(device.fingerprint, device.id)

  open([{ ...device, site: 's2' }])
  assert.throws(() => read(), missing)
  assert.deepEqual(read({ ...target, site: 's2' }).items.slice(2).map(({ id, siteIds }) => [id, siteIds]), [
    [remote.id, ['s2']], [viewer.id, ['s2']],
  ])

  open([{ ...device, site: 's2', generation: 2, fingerprint: 'e'.repeat(64) }])
  assert.throws(() => read({ ...target, site: 's2' }), missing)
  const current = { ...target, site: 's2', generation: 2 }
  assert.equal(read(current).generation, 2)
  open([])
  assert.throws(() => read(current), missing)
  inspect.prepare('UPDATE installation SET active = 1 WHERE id = ?').run(device.id)
  inspect.prepare('INSERT INTO assignment (id, site, generation, binding) VALUES (?, ?, ?, ?)')
    .run(device.id, current.site, current.generation, randomUUID())
  assert.throws(() => read(current), missing)
  assert.deepEqual(audit().map(row => row.returned_count), [4, 4])
})

test('device readers deny missing or invalid bindings before audit', t => {
  const { read, inspect, audit } = fixture(t)
  const update = inspect.prepare('UPDATE assignment SET binding = ? WHERE id = ?')
  for (const binding of ['', 'invalid', 'AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA']) {
    update.run(binding, device.id)
    assert.throws(() => read(), missing)
  }
  inspect.prepare('DELETE FROM assignment WHERE id = ?').run(device.id)
  assert.throws(() => read(), missing)
  assert.deepEqual(audit(), [])
  assert.equal(read({ site: device.site }).items.length, 3)
})

test('device reader cursors page 20 + 1 and reject other targets, filters and changed bindings', t => {
  const viewers = Array.from({ length: 20 }, (_, index) => {
    const id = `viewer-${String(index).padStart(2, '0')}`
    return { ...viewer, id, subject: id }
  })
  const { read, inspect, audit } = fixture(t, [admin, ...viewers.toReversed()])
  const first = read()
  assert.deepEqual(first.counts, { admin: 1, viewer: 20 })
  assert.deepEqual(first.items.map(item => item.id), [admin.id, ...viewers.slice(0, 19).map(item => item.id)])
  const cursor = first.nextCursor
  assert.ok(cursor)
  const second = read({ ...target, cursor })
  assert.deepEqual(second.items, [{ id: viewers[19].id, label: viewer.label, role: 'viewer', siteIds: ['s1'] }])
  assert.equal(second.nextCursor, null)
  const siteCursor = read({ site: 's1' }).nextCursor
  assert.ok(siteCursor)
  for (const query of [
    { ...target, device: sibling.id, cursor },
    { ...target, device: across.id, site: across.site, cursor },
    { ...target, role: 'viewer', cursor },
    { ...target, member: viewer.id, cursor },
    { site: 's1', cursor },
    { ...target, cursor: siteCursor },
  ]) {
    assert.throws(() => read(query), expired)
  }
  inspect.prepare('UPDATE assignment SET binding = ? WHERE id = ?').run(randomUUID(), device.id)
  assert.throws(() => read({ ...target, cursor }), expired)
  assert.equal(read().items.length, 20)
  assert.deepEqual(audit().map(row => row.returned_count), [20, 1, 20, 20])
})
