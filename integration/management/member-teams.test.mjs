import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { createRegistry } from './registry.mjs'
import { validateConfig } from './server/config.mjs'

const issuer = 'https://localhost:9445'
const admin = { issuer, subject: 'admin', id: 'admin', label: '관리자', role: 'admin', sites: [] }
const viewers = Array.from({ length: 21 }, (_, index) => {
  const id = `viewer-${String(index).padStart(2, '0')}`
  return { issuer, subject: id, id, label: id, role: 'viewer', sites: [index % 2 ? 'east' : 'west'] }
})
const unassigned = { ...viewers[0], subject: 'unassigned', id: 'unassigned', sites: [] }
const team = (id, memberIds = [], label = '운영팀') => ({ id, label, memberIds })
const invalidQuery = { status: 400, code: 'invalid-query' }
const expired = { status: 400, code: 'cursor-expired' }
const missing = { status: 404, code: 'not-found' }
const deviceTarget = { device: 'pc-west', generation: 1, site: 'west' }
const read = (registry, query = {}, actor = admin) => registry.memberScopes(actor, new URLSearchParams(query))

function settings(t) {
  const dir = mkdtempSync(join(tmpdir(), 'rete-member-teams-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return {
    origin: 'https://console.localhost:9443',
    reportPort: 9444,
    tls: { cert: join(dir, 'cert'), key: join(dir, 'key'), deviceCa: join(dir, 'ca') },
    db: join(dir, 'fleet.sqlite'),
    ui: join(dir, 'ui'),
    oidc: { issuer, ca: join(dir, 'ca'), clientId: 'fixture', clientSecret: 'fixture' },
    organization: { id: 'org', label: '조직' },
    sites: ['west', 'east'].map(id => ({ id, label: id })),
    members: [unassigned, ...viewers.toReversed(), admin],
    devices: ['west', 'east'].map(site => ({
      id: `pc-${site}`, site, name: site, fingerprint: (site === 'west' ? 'a' : 'b').repeat(64), generation: 1,
    })),
  }
}

function fixture(t, deviceTeams = false) {
  const config = settings(t)
  config.memberTeams = [
    team('z', [admin.id, ...viewers.toReversed().map(({ id }) => id)]),
    team('A', [viewers[0].id, viewers[1].id]),
    team('123'),
  ]
  if (deviceTeams) {
    config.members = [
      admin, ...viewers.toReversed().map(viewer => ({ ...viewer, sites: ['west', 'east'] })),
      { ...viewers[1], id: 'east-only', subject: 'east-only' },
      { ...unassigned, sites: ['west'] },
    ]
    config.memberTeams[0].memberIds.push('east-only')
    config.devices.push({ ...config.devices[0], id: 'pc-sibling', fingerprint: 'c'.repeat(64) })
  }
  const registry = createRegistry(config)
  t.after(() => registry.close())
  return { config, registry }
}

test('member team config validates the same inputs before either entry point can create a DB', t => {
  const config = settings(t)
  const valid = [
    [], [team('123', [], '팀'.repeat(80))],
    Array.from({ length: 100 }, (_, index) => team(`team-${index}`, [admin.id])),
  ]
  for (const memberTeams of valid) {
    const input = { ...config, memberTeams }
    assert.doesNotThrow(() => validateConfig(input))
    assert.doesNotThrow(() => createRegistry(input).close())
  }

  const invalid = [
    null, {}, [null], ['team'], Array(1),
    Array.from({ length: 101 }, (_, index) => team(`team-${index}`)),
    [{ id: 'x', label: '팀' }], [{ ...team('x'), extra: true }],
    [team('x'), team('x')], [team('x', 'admin')], [team('x', Array(1))],
    [team('x', ['missing'])], [team('x', [admin.id, admin.id])],
    ...['', '*', '~', 'a/b', 'a ', 'a'.repeat(65), 123].map(id => [team(id)]),
    ...['', ' 팀', '팀 ', '팀\n이름', '팀\u007f이름', '팀'.repeat(81), 1].map(label => [team('x', [], label)]),
  ]
  const invalidDb = join(dirname(config.db), 'invalid.sqlite')
  for (const memberTeams of invalid) {
    const input = { ...config, db: invalidDb, memberTeams }
    assert.throws(() => validateConfig(input), /Invalid configuration: memberTeams/)
    assert.throws(() => createRegistry(input).close(), { status: 400 })
    assert.equal(existsSync(invalidDb), false)
  }
})

test('selected member teams expose ordered catalog and full memberships with 20+1 pagination', t => {
  const { registry, config } = fixture(t)
  config.memberTeams[0].label = '변경'
  config.memberTeams[0].memberIds.splice(0)
  config.memberTeams.pop()

  const query = { team: 'z', role: 'viewer' }
  const first = read(registry, query)
  assert.equal(first.team, 'z')
  assert.deepEqual(first.teams, ['123', 'A', 'z'].map(id => ({ id, label: '운영팀' })))
  assert.deepEqual(first.counts, { admin: 1, viewer: 21 })
  assert.deepEqual(first.items.map(({ id }) => id), viewers.slice(0, 20).map(({ id }) => id))
  assert.deepEqual(first.items.map(({ teamIds }, index) => [index, teamIds]),
    viewers.slice(0, 20).map((_, index) => [index, index < 2 ? ['A', 'z'] : ['z']]))
  assert.ok(first.nextCursor)

  const last = read(registry, { ...query, cursor: first.nextCursor })
  assert.deepEqual(last, {
    ...first, items: [{ id: viewers[20].id, label: viewers[20].label, role: 'viewer',
      siteIds: ['west'], teamIds: ['z'] }], nextCursor: null,
  })
})

test('member team filters intersect site and member before counting roles', t => {
  const { registry } = fixture(t)
  const west = read(registry, { team: 'A', site: 'west' })
  assert.deepEqual(west.counts, { admin: 0, viewer: 1 })
  assert.deepEqual(west.items.map(({ id }) => id), [viewers[0].id])
  for (const [member, counts] of [
    [viewers[0].id, { admin: 0, viewer: 1 }],
    [viewers[1].id, { admin: 0, viewer: 0 }],
    [viewers[2].id, { admin: 0, viewer: 0 }],
  ]) {
    const page = read(registry, { team: 'A', site: 'west', member, role: 'admin' })
    assert.deepEqual(page.counts, counts)
    assert.deepEqual(page.items, [])
  }

  const empty = read(registry, { team: '123' })
  assert.equal(empty.team, '123')
  assert.deepEqual(empty.counts, { admin: 0, viewer: 0 })
  assert.deepEqual(empty.items, [])
  const none = read(registry, { team: '~' })
  assert.deepEqual(none.items, [{ id: unassigned.id, label: unassigned.label, role: 'viewer', siteIds: [], teamIds: [] }])
  assert.deepEqual(none.counts, { admin: 0, viewer: 1 })
  assert.deepEqual(read(registry, { team: '*', member: unassigned.id }).items, none.items)
})

test('invalid, unauthorized and mismatched team requests do not write audit rows', t => {
  const { registry, config } = fixture(t)
  const db = new DatabaseSync(config.db)
  t.after(() => db.close())
  const auditCount = () => db.prepare('SELECT count(*) AS count FROM member_scope_read_audit').get().count
  for (const query of ['team=', 'team=missing', 'team=%2F', 'team=%20A', 'team=*&team=*',
    'team=*&site=west&device=pc-west']) {
    assert.throws(() => read(registry, query), invalidQuery, query)
  }
  assert.throws(() => read(registry, { team: 'missing' }, { ...viewers[0], role: 'admin' }),
    { status: 403, code: 'forbidden' })
  assert.throws(() => read(registry, { team: '*' }, null), { status: 401, code: 'unauthenticated' })
  assert.equal(auditCount(), 0)

  const selected = read(registry, { team: 'z' })
  const legacy = read(registry)
  assert.ok(selected.nextCursor)
  assert.ok(legacy.nextCursor)
  for (const team of [undefined, '*', '~', 'A']) {
    const query = team === undefined ? {} : { team }
    assert.throws(() => read(registry, { ...query, cursor: selected.nextCursor }), expired)
  }
  for (const query of [{ team: '*', cursor: legacy.nextCursor },
    { team: 'z', site: 'west', cursor: selected.nextCursor },
    { team: 'z', role: 'viewer', cursor: selected.nextCursor }]) {
    assert.throws(() => read(registry, query), expired)
  }
  assert.equal(auditCount(), 2)
})

function checkAuditFailure(t, target) {
  const { registry, config } = fixture(t, target === deviceTarget)
  const db = new DatabaseSync(config.db)
  t.after(() => db.close())
  const audit = () => db.prepare('SELECT returned_count FROM member_scope_read_audit ORDER BY rowid')
    .all().map(row => row.returned_count)
  const query = { ...target, team: 'z', role: 'viewer' }
  const first = read(registry, query)
  const next = { ...query, cursor: first.nextCursor }
  assert.ok(next.cursor)
  db.exec(`
    CREATE TABLE team_fixture_parent (id INTEGER PRIMARY KEY);
    CREATE TABLE team_fixture_child (parent INTEGER REFERENCES team_fixture_parent(id) DEFERRABLE INITIALLY DEFERRED);
  `)
  for (const [timing, action, error] of [
    ['BEFORE', "SELECT RAISE(ABORT, 'fixture audit failure')", /fixture audit failure/],
    ['BEFORE', 'SELECT RAISE(IGNORE)', /audit insertion failed/],
    ['AFTER', 'INSERT INTO team_fixture_child VALUES (1)', /FOREIGN KEY constraint failed/],
  ]) {
    db.exec(`CREATE TRIGGER team_audit_fault ${timing} INSERT ON member_scope_read_audit BEGIN ${action}; END`)
    assert.throws(() => read(registry, next), error)
    assert.deepEqual(audit(), [20])
    db.exec('DROP TRIGGER team_audit_fault')
  }
  assert.equal(db.prepare('SELECT count(*) AS count FROM team_fixture_child').get().count, 0)
  assert.equal(read(registry, next).items.length, 1)
  assert.deepEqual(read(registry, { ...target, team: '123' }).items, [])
  assert.deepEqual(audit(), [20, 1, 0])
}

test('selected team reads return data only after a successful audit commit', t => checkAuditFailure(t, {}))
test('selected device team reads return data only after a successful audit commit', t => checkAuditFailure(t, deviceTarget))

test('device team results keep the installation context and intersect site, team and member before role', t => {
  const { registry } = fixture(t, true)
  const page = read(registry, { ...deviceTarget, team: 'A' })
  assert.deepEqual(page, {
    scopeRevision: read(registry, deviceTarget).scopeRevision,
    device: 'pc-west', generation: 1, siteId: 'west',
    team: 'A', teams: ['123', 'A', 'z'].map(id => ({ id, label: '운영팀' })),
    role: null, member: null, counts: { admin: 0, viewer: 2 }, nextCursor: null,
    items: viewers.slice(0, 2).map(({ id, label }) => ({
      id, label, role: 'viewer', siteIds: ['west'], teamIds: ['A', 'z'],
    })),
  })
  for (const [team, member, viewer] of [
    ['A', viewers[0].id, 1],
    ['A', viewers[2].id, 0],
    ['z', 'east-only', 0],
  ]) {
    const selected = read(registry, { ...deviceTarget, team, member, role: 'admin' })
    assert.deepEqual(selected.counts, { admin: 0, viewer })
    assert.deepEqual(selected.items, [])
  }
  const all = read(registry, { ...deviceTarget, team: '*' })
  assert.deepEqual(all.counts, { admin: 1, viewer: 22 })
  assert.deepEqual(all.items[0], { id: admin.id, label: admin.label, role: 'admin', siteIds: null, teamIds: ['z'] })
  const none = read(registry, { ...deviceTarget, team: '~' })
  assert.deepEqual(none.counts, { admin: 0, viewer: 1 })
  assert.deepEqual(none.items, [{
    id: unassigned.id, label: unassigned.label, role: 'viewer', siteIds: ['west'], teamIds: [],
  }])
})

test('device team reads reject invalid queries, outsiders and stale installations before auditing', t => {
  const { registry, config } = fixture(t, true)
  const db = new DatabaseSync(config.db)
  t.after(() => db.close())
  const query = { ...deviceTarget, team: 'z' }
  for (const invalid of [
    { device: query.device, generation: 1, team: 'z' },
    { ...query, team: 'missing' },
    { ...query, generation: '01' },
    'device=pc-west&generation=1&site=west&team=z&team=*',
  ]) {
    assert.throws(() => read(registry, invalid), invalidQuery)
  }
  assert.throws(() => read(registry, query, { ...viewers[0], role: 'admin' }),
    { status: 403, code: 'forbidden' })
  assert.throws(() => read(registry, query, null), { status: 401, code: 'unauthenticated' })
  for (const mismatch of [{ device: 'missing' }, { site: 'east' }, { generation: 2 }]) {
    assert.throws(() => read(registry, { ...query, ...mismatch }), missing)
  }
  db.prepare('UPDATE installation SET fingerprint = ? WHERE id = ?').run('d'.repeat(64), query.device)
  assert.throws(() => read(registry, query), missing)
  db.prepare('UPDATE installation SET fingerprint = ? WHERE id = ?').run('a'.repeat(64), query.device)
  db.prepare('UPDATE assignment SET binding = ? WHERE id = ?').run('invalid', query.device)
  assert.throws(() => read(registry, query), missing)
  db.prepare('DELETE FROM assignment WHERE id = ?').run(query.device)
  assert.throws(() => read(registry, query), missing)
  assert.equal(db.prepare('SELECT count(*) AS count FROM member_scope_read_audit').get().count, 0)
})

test('device team pagination binds cursors to the device, binding and team query', t => {
  const { registry, config } = fixture(t, true)
  const db = new DatabaseSync(config.db)
  t.after(() => db.close())
  const query = { ...deviceTarget, team: 'z', role: 'viewer' }
  const first = read(registry, query)
  const cursor = first.nextCursor
  assert.ok(cursor)
  assert.deepEqual(first.counts, { admin: 1, viewer: 21 })
  assert.deepEqual(first.items.map(({ id }) => id), viewers.slice(0, 20).map(({ id }) => id))
  assert.deepEqual(read(registry, { ...query, cursor }), {
    ...first,
    items: [{ id: viewers[20].id, label: viewers[20].label, role: 'viewer', siteIds: ['west'], teamIds: ['z'] }],
    nextCursor: null,
  })
  const otherQueries = [
    { ...query, device: 'pc-sibling' },
    { ...deviceTarget, role: query.role },
    { site: query.site, team: query.team, role: query.role },
    { ...query, team: '*' },
    { ...query, team: '~' },
    { ...query, team: 'A' },
  ]
  for (const other of otherQueries) {
    assert.throws(() => read(registry, { ...other, cursor }), expired)
  }
  for (const other of otherQueries.slice(0, 4)) {
    const otherCursor = read(registry, other).nextCursor
    assert.ok(otherCursor)
    assert.throws(() => read(registry, { ...query, cursor: otherCursor }), expired)
  }
  db.prepare('UPDATE assignment SET binding = ? WHERE id = ?').run(randomUUID(), query.device)
  assert.throws(() => read(registry, { ...query, cursor }), expired)
  assert.ok(read(registry, query).nextCursor)
  assert.deepEqual(db.prepare('SELECT returned_count FROM member_scope_read_audit ORDER BY rowid')
    .all().map(row => row.returned_count), [20, 1, 20, 20, 20, 20, 20])
})

test('team configuration preserves unselected responses and configured viewer site access', t => {
  const { registry, config } = fixture(t)
  const viewer = viewers[0]
  const { memberTeams: _, ...legacyConfig } = config
  const baseline = createRegistry({ ...legacyConfig, db: join(dirname(config.db), 'legacy.sqlite') })
  const empty = createRegistry({ ...legacyConfig, db: join(dirname(config.db), 'empty.sqlite'), memberTeams: [] })
  t.after(() => baseline.close())
  t.after(() => empty.close())

  for (const query of [{}, { site: 'west' }, { site: 'west', device: 'pc-west', generation: 1 }]) {
    const stable = ({ scopeRevision, nextCursor, ...page }) => ({ ...page, hasNextPage: nextCursor !== null })
    const page = read(registry, query)
    assert.equal(Object.hasOwn(page, 'team'), false)
    assert.equal(Object.hasOwn(page, 'teams'), false)
    assert.ok(page.items.every(item => !Object.hasOwn(item, 'teamIds')))
    assert.deepEqual(stable(page), stable(read(baseline, query)))
    assert.deepEqual(stable(read(empty, query)), stable(read(baseline, query)))
  }
  for (const instance of [empty, baseline]) {
    const all = read(instance, { team: '*' })
    assert.deepEqual(all.teams, [])
    assert.ok(all.items.every(item => Array.isArray(item.teamIds) && item.teamIds.length === 0))
    const none = read(instance, { team: '~' })
    assert.deepEqual(none.items, all.items)
    assert.deepEqual(none.counts, all.counts)
  }
  const access = registry.me(viewer)
  assert.deepEqual(access.permissions, baseline.me(viewer).permissions)
  assert.deepEqual(access.scope, baseline.me(viewer).scope)
  assert.deepEqual(access.scope.sites.map(({ id }) => id), ['west'])
  assert.equal(registry.detail(viewer, 'pc-west').device.id, 'pc-west')
  assert.throws(() => registry.detail(viewer, 'pc-east'), { status: 404, code: 'not-found' })
})
