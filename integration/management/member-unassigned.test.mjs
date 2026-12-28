import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { createRegistry } from './registry.mjs'

const member = (id, label, sites = [], role = 'viewer') =>
  ({ id, label, sites, role, subject: id, issuer: 'synthetic-member-unassigned' })
const admin = member('operator', 'Ops Reader', [], 'admin')
const assigned = member('a-assigned', 'Ops Reader', ['west'])
const outsideTeam = member('z-outside', 'Ops Reader')
const differentName = member('z-support', 'Support Reader')
const viewers = Array.from({ length: 21 }, (_, index) =>
  member(`viewer-${String(index).padStart(2, '0')}`, 'Ops Reader'))
const filter = { role: 'viewer', unassigned: '1' }
const invalid = { status: 400, code: 'invalid-query' }
const expired = { status: 400, code: 'cursor-expired' }

function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), 'rete-member-unassigned-'))
  const path = join(directory, 'registry.sqlite')
  const viewerIds = viewers.map(({ id }) => id)
  let registry
  let db
  t.after(() => {
    db?.close()
    registry?.close()
    rmSync(directory, { recursive: true, force: true })
  })
  registry = createRegistry({
    db: path,
    organization: { id: 'fixture-org', label: 'Fixture organization' },
    members: [outsideTeam, differentName, ...viewers.toReversed(), assigned, admin],
    memberTeams: [
      { id: 'ops', label: 'Operations', memberIds: [admin.id, assigned.id, differentName.id, ...viewerIds] },
      { id: 'readers', label: 'Readers', memberIds: viewerIds },
    ],
    sites: [{ id: 'west', label: 'West' }],
    devices: [{ id: 'pc-west', name: 'Fixture device', site: 'west', generation: 1, fingerprint: 'a'.repeat(64) }],
  })
  db = new DatabaseSync(path)
  return {
    read: (query = {}, actor = admin) => registry.memberScopes(actor, new URLSearchParams(query)),
    auditCounts: () => db.prepare('SELECT returned_count FROM member_scope_read_audit ORDER BY rowid')
      .all().map(row => row.returned_count),
  }
}

test('unassigned viewers intersect team and name before counts and pagination', t => {
  const { read, auditCounts } = fixture(t)
  const query = { ...filter, team: 'ops', name: 'oPs' }
  const expected = viewers.map(({ id, label, role }) =>
    ({ id, label, role, siteIds: [], teamIds: ['ops', 'readers'] }))
  const first = read(query)
  assert.equal(first.unassigned, true)
  assert.deepEqual(first.counts, { admin: 0, viewer: 21 })
  assert.deepEqual(first.items, expected.slice(0, 20))
  assert.ok(first.nextCursor)

  const last = read({ ...query, cursor: first.nextCursor })
  assert.equal(last.unassigned, true)
  assert.deepEqual(last.counts, first.counts)
  assert.deepEqual(last.items, expected.slice(20))
  assert.equal(last.nextCursor, null)

  const exact = read({ ...query, member: viewers.at(-1).id })
  assert.deepEqual(exact.counts, { admin: 0, viewer: 1 })
  assert.deepEqual(exact.items, expected.slice(20))
  for (const { id } of [admin, assigned, outsideTeam, differentName]) {
    const empty = read({ ...query, member: id })
    assert.deepEqual(empty.counts, { admin: 0, viewer: 0 }, id)
    assert.deepEqual(empty.items, [], id)
  }
  assert.deepEqual(auditCounts(), [20, 1, 1, 0, 0, 0, 0])
})

test('unassigned mode binds cursors even when ordinary mode selects identical rows', t => {
  const { read, auditCounts } = fixture(t)
  const ordinary = { role: 'viewer', team: 'readers' }
  const filtered = { ...ordinary, unassigned: '1' }
  const ordinaryPage = read(ordinary)
  const filteredPage = read(filtered)
  assert.equal(Object.hasOwn(ordinaryPage, 'unassigned'), false)
  assert.equal(filteredPage.unassigned, true)
  assert.deepEqual(filteredPage.items, ordinaryPage.items)
  assert.deepEqual(filteredPage.counts, ordinaryPage.counts)
  assert.ok(ordinaryPage.nextCursor)
  assert.ok(filteredPage.nextCursor)
  assert.throws(() => read({ ...ordinary, cursor: filteredPage.nextCursor }), expired)
  assert.throws(() => read({ ...filtered, cursor: ordinaryPage.nextCursor }), expired)
  assert.deepEqual(auditCounts(), [20, 20])
})

test('unassigned mode requires a configured administrator and rejects incompatible queries', t => {
  const { read, auditCounts } = fixture(t)
  assert.throws(() => read(filter, null), { status: 401, code: 'unauthenticated' })
  assert.throws(() => read(filter, { ...admin, subject: 'unknown' }), { status: 403, code: 'no-membership' })
  assert.throws(() => read(filter, { ...viewers[0], role: 'admin' }), { status: 403, code: 'forbidden' })

  for (const query of [
    'unassigned=1',
    'role=admin&unassigned=1',
    'role=viewer&unassigned=',
    'role=viewer&unassigned=0',
    'role=viewer&unassigned=true',
    'role=viewer&unassigned=01',
    'role=viewer&unassigned=1&unassigned=1',
    'role=viewer&unassigned=1&role=viewer',
  ]) {
    assert.throws(() => read(query), invalid, query)
  }
  for (const incompatible of [
    { site: 'west' },
    { device: 'pc-west' },
    { generation: '1' },
    { site: 'west', device: 'pc-west', generation: '1' },
    { site: 'west', device: 'pc-west', generation: '1', team: 'ops', grant: '12345678-1234-4234-8234-123456789abc' },
  ]) {
    assert.throws(() => read({ ...filter, ...incompatible }), invalid, JSON.stringify(incompatible))
  }
  assert.deepEqual(auditCounts(), [])
})
