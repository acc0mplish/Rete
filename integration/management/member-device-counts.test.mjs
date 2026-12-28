import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { createRegistry } from './registry.mjs'
import { actorHash } from './registry/receipts.mjs'

const member = (id, sites = [], role = 'viewer') =>
  ({ id, label: id, sites, role, subject: id, issuer: 'fixture-issuer' })
const admin = member('admin', [], 'admin')
const multi = member('multi', ['west', 'east'])
const emptyScope = member('empty-scope', ['empty'])
const unassigned = member('unassigned')
const viewers = Array.from({ length: 21 }, (_, index) =>
  member(`reader-${String(index).padStart(2, '0')}`, ['west']))
const device = (id, site, digit) =>
  ({ id, name: id, site, generation: 1, fingerprint: digit.repeat(64) })
const devices = [device('pc-west', 'west', 'a'), device('pc-spare', 'west', 'b'),
  device('pc-east', 'east', 'c'), device('pc-north', 'north', 'd')]
const target = { device: 'pc-west', generation: '1', site: 'west' }
const enabled = { deviceCounts: '1' }
const invalid = { status: 400, code: 'invalid-query' }
const expired = { status: 400, code: 'cursor-expired' }

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'rete-member-device-counts-'))
  let registry
  let db
  t.after(() => {
    db?.close()
    registry?.close()
    rmSync(dir, { force: true, recursive: true })
  })
  const config = {
    db: join(dir, 'registry.sqlite'),
    organization: { id: 'org', label: 'Organization' },
    sites: ['west', 'east', 'north', 'empty'].map(id => ({ id, label: id })),
    members: [admin, multi, emptyScope, unassigned, ...viewers],
    memberTeams: [{ id: 'ops', label: 'Operations', memberIds: viewers.map(({ id }) => id) }],
    plannedAssets: [{ id: 'planned', name: 'Planned', site: 'west' },
      { id: 'planned-empty', name: 'Planned in empty site', site: 'empty' }],
  }
  createRegistry({ ...config, devices: [...devices, device('retired', 'west', 'e')] }).close()
  registry = createRegistry({ ...config, devices })
  db = new DatabaseSync(config.db)
  return {
    registry, db,
    read: (query = {}, actor = admin) => registry.memberScopes(actor, new URLSearchParams(query)),
    audit: () => db.prepare('SELECT actor_hash, returned_count FROM member_scope_read_audit ORDER BY rowid')
      .all().map(row => [row.actor_hash, row.returned_count]),
  }
}

test('counts current registrations across effective sites, including suspended devices', t => {
  const { registry, read } = fixture(t)
  const { revision } = registry.detail(admin, 'pc-spare').device.reportControl
  assert.equal(registry.controlReport(admin, 'pc-spare', { action: 'suspend', revision }).suspended, true)

  for (const [member, count] of [[admin, 4], [multi, 3], [viewers[0], 2], [unassigned, 0]]) {
    const page = read({ ...enabled, member: member.id })
    assert.equal(page.deviceCounts, true)
    assert.deepEqual(page.items.map(({ id, deviceCount }) => [id, deviceCount]), [[member.id, count]])
  }
  for (const [site, expected] of [
    ['west', [[admin.id, 2], [multi.id, 2]]],
    ['east', [[admin.id, 1], [multi.id, 1]]],
    ['north', [[admin.id, 1]]],
    ['empty', [[admin.id, 0]]],
  ]) {
    const page = read({ ...enabled, site, name: 'i' })
    assert.deepEqual(page.items.map(({ id, deviceCount }) => [id, deviceCount]), expected)
  }
  const missing = read({ ...enabled, member: 'unknown' })
  assert.equal(missing.deviceCounts, true)
  assert.deepEqual(missing.items, [])
  const withoutSites = read({ ...enabled, role: 'viewer', unassigned: '1' })
  assert.equal(withoutSites.unassigned, true)
  assert.deepEqual(withoutSites.items.map(({ id, deviceCount }) => [id, deviceCount]), [[unassigned.id, 0]])
})

test('presence filters before team pagination and binds cursors to the filter', t => {
  const { read, audit } = fixture(t)
  const query = { ...enabled, team: 'ops', site: 'west', role: 'viewer' }
  const legacy = read(query)
  const present = { ...query, devicePresence: 'present' }
  const first = read(present)
  assert.equal(Object.hasOwn(legacy, 'devicePresence'), false)
  assert.equal(first.devicePresence, 'present')
  assert.deepEqual(first.counts, { admin: 0, viewer: 21 })
  assert.deepEqual(first.items.map(({ id, deviceCount }) => [id, deviceCount]),
    viewers.slice(0, 20).map(({ id }) => [id, 2]))
  assert.ok(legacy.nextCursor)
  assert.ok(first.nextCursor)
  const last = read({ ...present, cursor: first.nextCursor })
  assert.deepEqual(last.counts, first.counts)
  assert.equal(last.devicePresence, 'present')
  assert.equal(last.nextCursor, null)
  assert.deepEqual(last.items.map(({ id, deviceCount }) => [id, deviceCount]), [[viewers[20].id, 2]])
  assert.throws(() => read({ ...present, cursor: legacy.nextCursor }), expired)
  assert.throws(() => read({ ...query, cursor: first.nextCursor }), expired)
  assert.throws(() => read({ ...query, devicePresence: 'empty', cursor: first.nextCursor }), expired)
  const empty = read({ ...query, devicePresence: 'empty' })
  assert.equal(empty.devicePresence, 'empty')
  assert.deepEqual(empty.counts, { admin: 0, viewer: 0 })
  assert.deepEqual(empty.items, [])
  assert.equal(empty.nextCursor, null)
  assert.deepEqual(audit(), [20, 20, 1, 0].map(count => [actorHash(admin), count]))
})

test('presence distinguishes assigned empty sites from unassigned members and includes suspended registrations', t => {
  const { registry, read } = fixture(t)
  const empty = { ...enabled, devicePresence: 'empty' }
  const present = { ...enabled, devicePresence: 'present' }
  const withoutSites = { role: 'viewer', unassigned: '1' }
  assert.deepEqual(read(empty).items.map(({ id, siteIds, deviceCount }) => [id, siteIds, deviceCount]), [
    [emptyScope.id, ['empty'], 0], [unassigned.id, [], 0],
  ])
  const selected = read({ ...empty, site: 'empty' })
  assert.deepEqual(selected.counts, { admin: 1, viewer: 1 })
  assert.deepEqual(selected.items.map(({ id, deviceCount }) => [id, deviceCount]),
    [[admin.id, 0], [emptyScope.id, 0]])
  assert.deepEqual(read({ ...empty, ...withoutSites }).items.map(({ id }) => id), [unassigned.id])
  const none = read({ ...present, ...withoutSites })
  assert.deepEqual(none.counts, { admin: 0, viewer: 0 })
  assert.deepEqual(none.items, [])

  const { revision } = registry.detail(admin, 'pc-east').device.reportControl
  assert.equal(registry.controlReport(admin, 'pc-east', { action: 'suspend', revision }).suspended, true)
  const suspended = read({ ...present, site: 'east', member: multi.id, name: 'MULTI' })
  assert.deepEqual(suspended.items.map(({ id, deviceCount }) => [id, deviceCount]), [[multi.id, 1]])
})

test('presence rejects unauthorized and invalid queries and fails closed on a missing audit row', t => {
  const { read, audit, db } = fixture(t)
  const present = { ...enabled, devicePresence: 'present' }
  assert.throws(() => read(present, multi), { status: 403, code: 'forbidden' })
  for (const query of [
    'devicePresence=present', 'deviceCounts=0&devicePresence=present', 'deviceCounts=1&devicePresence',
    'deviceCounts=1&devicePresence=other', 'deviceCounts=1&devicePresence=empty&devicePresence=present',
    { ...present, device: target.device }, { ...present, generation: target.generation }, { ...present, ...target },
    { ...present, ...target, role: 'viewer', team: 'ops', grant: '12345678-1234-4234-8234-123456789abc' },
  ]) {
    assert.throws(() => read(query), invalid, JSON.stringify(query))
  }
  assert.deepEqual(audit(), [])
  const noMatches = { ...present, site: 'empty' }
  db.exec(`
    CREATE TRIGGER member_device_audit_fault BEFORE INSERT ON member_scope_read_audit
    BEGIN SELECT RAISE(IGNORE); END;
  `)
  assert.throws(() => read(noMatches), /audit insertion failed/)
  assert.deepEqual(audit(), [])
  db.exec('DROP TRIGGER member_device_audit_fault')
  assert.deepEqual(read(noMatches).items, [])
  assert.deepEqual(audit(), [[actorHash(admin), 0]])
})

test('team pagination binds cursors to the option and current counts while legacy reads keep their shape', t => {
  const { read, audit, db } = fixture(t)
  const query = { team: 'ops', role: 'viewer' }
  const legacy = read(query)
  const first = read({ ...query, ...enabled })
  assert.ok(legacy.nextCursor)
  assert.ok(first.nextCursor)
  assert.deepEqual(first, {
    ...legacy, deviceCounts: true, nextCursor: first.nextCursor,
    items: legacy.items.map(item => ({ ...item, deviceCount: 2 })),
  })
  assert.equal(Object.hasOwn(legacy, 'deviceCounts'), false)
  assert.ok(legacy.items.every(item => !Object.hasOwn(item, 'deviceCount')))
  assert.deepEqual(first.counts, { admin: 0, viewer: 21 })
  assert.deepEqual(first.items.map(({ id }) => id), viewers.slice(0, 20).map(({ id }) => id))
  assert.ok(first.items.every(({ teamIds }) => teamIds.length === 1 && teamIds[0] === 'ops'))

  const next = { ...query, ...enabled, cursor: first.nextCursor }
  const last = read(next)
  assert.deepEqual(last, {
    ...first, nextCursor: null, items: [{ ...first.items[0], id: viewers[20].id, label: viewers[20].label }],
  })
  assert.throws(() => read({ ...query, cursor: first.nextCursor }), expired)
  assert.throws(() => read({ ...query, ...enabled, cursor: legacy.nextCursor }), expired)
  assert.throws(() => read({ ...next, team: '*' }), expired)
  db.prepare('UPDATE installation SET active = 0 WHERE id = ?').run('pc-spare')
  assert.throws(() => read(next), expired)
  assert.equal(read({ ...query, ...enabled }).items[0].deviceCount, 1)
  const legacyLast = read({ ...query, cursor: legacy.nextCursor })
  const byDevice = read({ ...target, member: multi.id })
  assert.equal(Object.hasOwn(byDevice, 'deviceCounts'), false)
  assert.deepEqual(byDevice.items, [{ id: multi.id, label: multi.label, role: 'viewer', siteIds: ['west'] }])
  assert.deepEqual(legacyLast.items, [{ id: viewers[20].id, label: viewers[20].label, role: 'viewer',
    siteIds: ['west'], teamIds: ['ops'] }])
  assert.deepEqual(audit(), [20, 20, 1, 20, 1, 1].map(count => [actorHash(admin), count]))
})

test('rejects unauthorized or incompatible requests and returns counts only after audit succeeds', t => {
  const { read, audit, db } = fixture(t)
  assert.throws(() => read(enabled, null), { status: 401, code: 'unauthenticated' })
  assert.throws(() => read(enabled, { ...admin, subject: 'unknown' }), { status: 403, code: 'no-membership' })
  assert.throws(() => read(enabled, { ...multi, role: 'admin' }), { status: 403, code: 'forbidden' })

  for (const query of [
    'deviceCounts=', 'deviceCounts=0', 'deviceCounts=true', 'deviceCounts=01',
    'deviceCounts=1&deviceCounts=1', 'deviceCounts=1&device=pc-west', 'deviceCounts=1&generation=1',
    { ...enabled, ...target },
    { ...enabled, ...target, role: 'viewer', team: 'ops', grant: '12345678-1234-4234-8234-123456789abc' },
  ]) {
    assert.throws(() => read(query), invalid, JSON.stringify(query))
  }
  assert.throws(() => read({ ...enabled, site: 'missing' }), { status: 404, code: 'not-found' })
  assert.deepEqual(audit(), [])

  db.exec(`
    CREATE TRIGGER member_device_audit_fault BEFORE INSERT ON member_scope_read_audit
    BEGIN SELECT RAISE(IGNORE); END;
  `)
  assert.throws(() => read(enabled), /audit insertion failed/)
  assert.deepEqual(audit(), [])
  db.exec('DROP TRIGGER member_device_audit_fault')
  assert.deepEqual(read({ ...enabled, member: 'unknown' }).items, [])
  assert.deepEqual(audit(), [[actorHash(admin), 0]])
})

test('device count reads roll back audit deletion, mutation and extra rows before a successful retry', t => {
  const { read, db } = fixture(t)
  const audit = () => db.prepare('SELECT rowid, * FROM member_scope_read_audit ORDER BY rowid').all()
  const query = { ...enabled, member: multi.id }
  const expected = read(query)
  for (const action of [
    'DELETE FROM member_scope_read_audit WHERE rowid = NEW.rowid',
    'UPDATE member_scope_read_audit SET returned_count = 0 WHERE rowid = NEW.rowid',
    `INSERT INTO member_scope_read_audit (rowid, organization_id, actor_hash, recorded_at, returned_count)
     VALUES (-1, NEW.organization_id, NEW.actor_hash, NEW.recorded_at, NEW.returned_count)`,
  ]) {
    const before = audit()
    db.exec(`CREATE TRIGGER member_device_audit_fault AFTER INSERT ON member_scope_read_audit BEGIN ${action}; END`)
    assert.throws(() => read(query), /audit insertion failed/)
    assert.deepEqual(audit(), before)
    db.exec('DROP TRIGGER member_device_audit_fault')
    assert.deepEqual(read(query), expected)
    const after = audit()
    assert.equal(after.length, before.length + 1)
    assert.deepEqual(after.slice(0, -1), before)
    assert.equal(after.at(-1).returned_count, expected.items.length)
  }
})
