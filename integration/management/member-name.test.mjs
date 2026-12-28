import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { createRegistry } from './registry.mjs'

const name = '한글 Ops.+'
const member = (id, label, sites = ['west'], role = 'viewer', subject = id) =>
  ({ id, label, sites, role, subject, issuer: 'synthetic-member-name' })
const admin = member('operator', name, [], 'admin')
const twins = [
  member('Viewer-A', name, ['east', 'west']),
  member('viewer-b', name),
]
const east = member('viewer-east', name.normalize('NFD'), ['east'])
const outsideTeam = member('viewer-other', name)
const idOnly = member('id-marker', 'Unrelated', ['west'], 'viewer', 'subject-marker')
const deviceQuery = { site: 'west', device: 'pc-west', generation: 1 }
const invalid = { status: 400, code: 'invalid-query' }
const expired = { status: 400, code: 'cursor-expired' }

function fixture(t, members = [outsideTeam, east, ...twins.toReversed(), idOnly, admin],
  teamMembers = [admin, ...twins, east, idOnly]) {
  const directory = mkdtempSync(join(tmpdir(), 'rete-member-name-'))
  const path = join(directory, 'registry.sqlite')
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
    members,
    memberTeams: [{ id: 'ops', label: 'team-marker', memberIds: teamMembers.map(({ id }) => id) }],
    sites: ['west', 'east'].map(id => ({ id, label: id })),
    devices: [{ id: 'pc-west', name: 'Fixture device', site: 'west', generation: 1, fingerprint: 'a'.repeat(64) }],
  })
  db = new DatabaseSync(path)
  return {
    db,
    read: (query = {}, actor = admin) => registry.memberScopes(actor, new URLSearchParams(query)),
    readPairs: pairs => registry.memberScopes(admin, pairs),
    audit: () => db.prepare('SELECT * FROM member_scope_read_audit ORDER BY rowid').all(),
  }
}

test('member name validates query characters and UTF-16 length while preserving omitted and accepted values', t => {
  const { read, readPairs, audit } = fixture(t)
  for (const value of [
    '', ' ', ' Ops', 'Ops ', '\u00a0Ops', 'Ops\u3000', 'O\u0000ps', 'O\nps',
    'O\u007fps', 'O\u0085ps', 'O\ufffdps', 'O\ud800ps', 'O\udc00ps',
    'a'.repeat(81), '😀'.repeat(40) + 'a',
  ]) {
    // URLSearchParams replaces isolated surrogates before registry validation.
    for (const invoke of [() => read({ name: value }), () => readPairs([['name', value]])]) {
      assert.throws(invoke, invalid, JSON.stringify(value))
    }
  }
  assert.throws(() => read('name=Ops&name=Ops'), invalid)
  assert.throws(() => read('name=%FF'), invalid)
  assert.deepEqual(audit(), [])
  assert.equal(Object.hasOwn(read(), 'name'), false)
  for (const value of ['O', 'a'.repeat(80), '😀'.repeat(40), 'Ops.+']) {
    assert.equal(read({ name: value }).name, value)
  }
})

test('member name is a literal NFC case-insensitive label substring and keeps distinct IDs', t => {
  const { read } = fixture(t)
  const raw = '한글 oPS.+'.normalize('NFD')
  const result = read({ name: raw })
  assert.equal(result.name, raw)
  assert.deepEqual(result.counts, { admin: 1, viewer: 4 })
  assert.deepEqual(result.items.map(({ id, label }) => [id, label]),
    [admin, ...twins, east, outsideTeam].map(({ id, label }) => [id, label]))
  assert.deepEqual(read({ name: '.+' }).items, result.items)
  assert.deepEqual(read({ name: '글 Op' }).items, result.items)
  for (const value of ['Ops.*', 'id-marker', 'subject-marker', 'team-marker']) {
    assert.deepEqual(read({ name: value, team: '*' }).items, [], value)
  }
})

test('member name intersects exact ID, team and bound device site before role selection', t => {
  const { read } = fixture(t)
  const query = { name: 'ops', team: 'ops', ...deviceQuery, role: 'viewer' }
  const result = read(query)
  assert.deepEqual(result.counts, { admin: 1, viewer: 2 })
  assert.deepEqual(result.items, twins.map(({ id, label, role }) =>
    ({ id, label, role, siteIds: ['west'], teamIds: ['ops'] })))
  assert.equal(result.device, deviceQuery.device)
  assert.equal(result.generation, deviceQuery.generation)
  assert.deepEqual(read({ ...query, member: twins[0].id }).counts, { admin: 0, viewer: 1 })
  assert.deepEqual(read({ ...query, member: twins[0].id }).items, [result.items[0]])
  assert.deepEqual(read({ ...query, member: twins[0].id.toLowerCase() }).counts, { admin: 0, viewer: 0 })
  const siteOnly = read({ name: query.name, team: query.team, site: 'west', role: 'viewer' })
  assert.deepEqual(siteOnly.items[0].siteIds, ['east', 'west'])
  for (const override of [{ generation: 2 }, { site: 'east' }, { device: 'missing' }]) {
    assert.throws(() => read({ ...query, ...override }), { status: 404, code: 'not-found' })
  }
})

test('member name reads require configured administrator identity and leave denied reads unaudited', t => {
  const { read, audit } = fixture(t)
  assert.throws(() => read({ name: 'Ops' }, { ...twins[0], role: 'admin' }), { status: 403, code: 'forbidden' })
  assert.throws(() => read({ name: 'Ops' }, { ...admin, subject: 'unknown' }), { status: 403, code: 'no-membership' })
  assert.throws(() => read({ name: 'Ops' }, null), { status: 401, code: 'unauthenticated' })
  assert.deepEqual(audit(), [])
})

test('member name cursors cover 20+1 rows and bind raw name presence and spelling', t => {
  const viewers = Array.from({ length: 21 }, (_, index) =>
    member(`viewer-${String(index).padStart(2, '0')}`, name))
  const { read, audit } = fixture(t, [admin, ...viewers.toReversed()], [admin, ...viewers])
  const base = { ...deviceQuery, team: 'ops', role: 'viewer' }
  const query = { ...base, name: '한글 Ops' }
  const first = read(query)
  assert.deepEqual(first.counts, { admin: 1, viewer: 21 })
  assert.deepEqual(first.items.map(({ id }) => id), viewers.slice(0, 20).map(({ id }) => id))
  assert.ok(first.nextCursor)
  const last = read({ ...query, cursor: first.nextCursor })
  assert.equal(last.name, query.name)
  assert.deepEqual(last.counts, first.counts)
  assert.deepEqual(last.items.map(({ id }) => id), [viewers[20].id])
  assert.equal(last.nextCursor, null)

  const unfiltered = read(base)
  assert.deepEqual(unfiltered.items, first.items)
  assert.deepEqual(unfiltered.counts, first.counts)
  assert.ok(unfiltered.nextCursor)
  assert.throws(() => read({ ...query, cursor: unfiltered.nextCursor }), expired)
  assert.throws(() => read({ ...base, cursor: first.nextCursor }), expired)
  for (const changed of [query.name.toLowerCase(), query.name.normalize('NFD'), 'Ops']) {
    assert.throws(() => read({ ...query, name: changed, cursor: first.nextCursor }), expired)
  }
  assert.deepEqual(audit().map(row => row.returned_count), [20, 1, 20])
})

test('member name audit omits the search term and rolls back a failed commit', t => {
  const { db, read, audit } = fixture(t)
  const query = { name: 'synthetic-audit-search-marker', ...deviceQuery }
  assert.deepEqual(read(query).items, [])
  const before = audit()
  assert.equal(before.length, 1)
  assert.deepEqual(Object.keys(before[0]).sort(),
    ['actor_hash', 'organization_id', 'recorded_at', 'returned_count'])
  assert.equal(before[0].returned_count, 0)
  assert.ok(!JSON.stringify(before).includes(query.name))

  db.exec(`
    CREATE TRIGGER reject_name_audit BEFORE INSERT ON member_scope_read_audit
    BEGIN SELECT RAISE(IGNORE); END;
  `)
  assert.throws(() => read(query), /audit insertion failed/)
  assert.deepEqual(audit(), before)
  db.exec(`
    DROP TRIGGER reject_name_audit;
    CREATE TABLE fixture_parent (id INTEGER PRIMARY KEY);
    CREATE TABLE fixture_child (parent INTEGER REFERENCES fixture_parent(id) DEFERRABLE INITIALLY DEFERRED);
    CREATE TRIGGER reject_name_audit AFTER INSERT ON member_scope_read_audit
    BEGIN INSERT INTO fixture_child VALUES (1); END;
  `)
  assert.throws(() => read(query), /FOREIGN KEY constraint failed/)
  assert.deepEqual(audit(), before)
  assert.deepEqual(db.prepare('SELECT * FROM fixture_child').all(), [])
  db.exec('DROP TRIGGER reject_name_audit')
  assert.equal(read(query).name, query.name)
  assert.deepEqual(audit().map(row => row.returned_count), [0, 0])
})
