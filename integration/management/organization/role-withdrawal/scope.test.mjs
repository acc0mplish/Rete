import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { createWithdrawalScope } from './scope.mjs'
import { openWithdrawalStore } from './store.mjs'

const organizationId = 'synthetic-org'
const issuer = 'https://synthetic-issuer.invalid'
const checkedAt = 1_800_000_000_000
const selection = Object.freeze({ organizationId, memberId: 'viewer' })
const request = Object.freeze({ headers: Object.freeze({ cookie: 'synthetic-cookie=fixture-only' }) })
const denied = error => error?.code === 'organization-role-denied' && Number.isInteger(error.status)

function principal(id, role, permissions) {
  return {
    organizationId, issuer, subject: 'synthetic-subject-' + id, id, role, permissions,
    enabled: true, source: 'oidc', label: id, revision: id + '-rev', syncedAt: checkedAt,
    sites: ['s1'], groups: ['g1'],
  }
}

function fixture(t) {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  const store = openWithdrawalStore(db, { organizationId, initialize: true })
  const state = {
    actor: principal('admin', 'admin', ['member.read', 'role.manage', 'device.read', 'export', 'session.run']),
    target: principal('viewer', 'viewer', ['device.read', 'export', 'member.edit', 'member.read']),
    other: principal('other-viewer', 'viewer', ['export']),
    now: checkedAt,
    login: { organizationId, issuer, subject: 'synthetic-subject-admin', sessionRevision: 'synthetic-login-a', mfa: true },
  }
  const directory = {
    list: () => [state.actor, state.target, state.other].filter(Boolean),
    resolve: identity => directory.list().find(row =>
      row.issuer === identity.issuer && row.subject === identity.subject) ?? null,
  }
  const clock = () => state.now
  const scope = createWithdrawalScope({ organizationId, directory, clock, store })
  const roles = scope.bind(req => req === request ? state.login : null)
  const inspect = (query = selection) => roles.inspect(request, query)
  const withdraw = (revision, permission = 'device.read', query = selection) =>
    roles.withdraw(request, { ...query, revision, permission })
  return { state, db, store, scope, roles, inspect, withdraw }
}

function assertState(store, generation, events) {
  assert.deepEqual(store.read(), { generation, events })
}

function tables(db) {
  return db.prepare("SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all()
    .map(({ name }) => '"' + name.replaceAll('"', '""') + '"')
}

test('committed withdrawal is synchronous, recorded once, and visible in both directory reads', t => {
  const { state, db, store, scope, roles, inspect, withdraw } = fixture(t)
  const before = scope.directory.resolve(state.target)
  assert.ok(Object.isFrozen(roles))
  const preview = inspect()
  assert.deepEqual(Object.keys(preview).sort(), ['memberId', 'organizationId', 'permissions', 'revision'])
  assert.equal(preview.organizationId, organizationId)
  assert.equal(preview.memberId, selection.memberId)
  assert.deepEqual([...preview.permissions].sort(), ['device.read', 'export'])
  assert.equal(typeof preview.revision, 'string')
  assert.ok(preview.revision.length > 0)
  assertState(store, 0, [])
  assert.deepEqual(withdraw(preview.revision), { generation: 1, memberId: 'viewer', permission: 'device.read' })

  const targetKey = createHash('sha256').update(JSON.stringify([
    organizationId, state.target.id, issuer, state.target.subject,
  ])).digest('hex')
  const event = {
    sequence: 1, actorId: 'admin', memberId: 'viewer', targetKey, permission: 'device.read', checkedAt,
  }
  assertState(store, 1, [event])
  const persisted = JSON.stringify(tables(db).flatMap(table => db.prepare('SELECT * FROM main.' + table).all()))
  assert.ok(persisted.includes(targetKey))
  for (const secret of [issuer, state.actor.subject, state.target.subject, request.headers.cookie, state.login.sessionRevision]) {
    assert.ok(!persisted.includes(secret))
  }
  const snapshot = store.read()
  for (const object of [snapshot, snapshot.events, snapshot.events[0]]) assert.ok(Object.isFrozen(object))
  const current = scope.directory.resolve(state.target)
  assert.deepEqual(current.permissions, before.permissions.filter(value => value !== event.permission))
  assert.notEqual(current.revision, before.revision)
  assert.deepEqual(scope.directory.list().find(row => row.id === 'viewer'), current)
  assert.ok(state.target.permissions.includes(event.permission))
  assert.deepEqual(inspect().permissions, ['export'])
  assert.throws(() => withdraw(preview.revision, 'export'), denied)
  assert.throws(() => withdraw(inspect().revision), denied)
  assertState(store, 1, [event])

  state.target = { ...state.target, subject: 'synthetic-replacement' }
  assert.throws(() => scope.directory.resolve(state.target), denied)
  assert.throws(() => scope.directory.list(), denied)
  state.target = { ...state.target, id: 'replacement-viewer' }
  assert.deepEqual(scope.directory.resolve(state.target).permissions, state.target.permissions)
  assert.deepEqual(scope.directory.list().find(row => row.id === state.target.id).permissions,
    state.target.permissions)
})

const changes = [
  ['actor role', s => { s.actor = { ...s.actor, role: 'viewer' } }],
  ['actor revision', s => { s.actor = { ...s.actor, revision: 'admin-revised' } }],
  ['actor identity', s => { s.actor = { ...s.actor, id: 'replacement-admin' } }],
  ['actor scope still covering target', s => { s.actor = { ...s.actor, sites: ['s1', 's2'] } }],
  ['actor loses role.manage', s => { s.actor.permissions = ['member.read', 'device.read'] }],
  ['actor loses member.read', s => { s.actor.permissions = ['role.manage', 'device.read'] }],
  ['actor loses requested permission', s => { s.actor.permissions = ['member.read', 'role.manage'] }],
  ['target promoted', s => { s.target = { ...s.target, role: 'admin' } }],
  ['target revision', s => { s.target = { ...s.target, revision: 'viewer-revised' } }],
  ['target permission set', s => { s.target.permissions = ['device.read'] }],
  ['target site outside scope', s => { s.target.sites = ['s1', 's2'] }],
  ['target group outside scope', s => { s.target.groups = ['g1', 'g2'] }],
  ['target has no sites', s => { s.target.sites = [] }],
  ['target has no groups', s => { s.target.groups = [] }],
  ['target disabled', s => { s.target.enabled = false }],
  ['target missing', s => { s.target = null }],
  ['target switches organization', s => { s.target.organizationId = 'other-org' }],
  ['target switches issuer', s => { s.target.issuer = 'https://other.invalid' }],
  ['login revoked', s => { s.login = null }],
  ['login revision', s => { s.login.sessionRevision = 'synthetic-login-b' }],
  ['login loses MFA', s => { s.login.mfa = false }],
  ['login uses other organization', s => { s.login.organizationId = 'other-org' }],
  ['login uses different subject', s => { s.login.subject = 'synthetic-subject-viewer' }],
  ['login uses different issuer', s => { s.login.issuer = 'https://other.invalid' }],
  ['stale actor', s => { s.actor.syncedAt -= 300_001 }],
  ['stale target', s => { s.target.syncedAt -= 300_001 }],
  ['clock ages both records', s => { s.now += 300_001 }],
  ['clock precedes directory sync', s => { s.now-- }],
  ['clock is invalid', s => { s.now = NaN }],
]

for (const [name, change] of changes) {
  test(`withdraw denies a preview after ${name} changes`, t => {
    const { state, store, inspect, withdraw } = fixture(t)
    const { revision } = inspect()
    change(state)
    assert.throws(() => withdraw(revision), denied)
    assertState(store, 0, [])
  })
}

test('inspect and withdraw deny out-of-scope or forged requests without a success event', t => {
  const { store, roles, inspect, withdraw } = fixture(t)
  const { revision } = inspect()
  for (const query of [
    { ...selection, organizationId: 'other-org' },
    { ...selection, memberId: 'admin' },
    { ...selection, memberId: 'missing' },
    { ...selection, memberId: 'invalid/id' },
  ]) {
    assert.throws(() => inspect(query), denied)
    assert.throws(() => withdraw(revision, 'device.read', query), denied)
  }
  for (const permission of ['member.read', 'role.manage', 'member.edit', 'session.run', 'invalid']) {
    assert.throws(() => withdraw(revision, permission), denied)
  }
  assert.throws(() => roles.inspect({ ...request, mfa: true }, selection), denied)
  const forged = (revision[0] === 'a' ? 'b' : 'a') + revision.slice(1)
  assert.throws(() => withdraw(forged), denied)
  assertState(store, 0, [])
})

test('a withdrawal by another bound caller invalidates an outstanding preview', t => {
  const { state, scope, store, inspect, withdraw } = fixture(t)
  const { revision } = inspect()
  const second = scope.bind(() => ({ ...state.login, sessionRevision: 'synthetic-login-b' }))
  const otherSelection = { ...selection, memberId: state.other.id }
  const preview = second.inspect(request, otherSelection)
  assert.deepEqual(second.withdraw(request, { ...otherSelection, revision: preview.revision, permission: 'export' }),
    { generation: 1, memberId: state.other.id, permission: 'export' })
  const committed = store.read().events
  assert.throws(() => withdraw(revision), denied)
  assertState(store, 1, committed)
})

test('SQLite insert failure denies the withdrawal and rolls back storage', t => {
  const { db, store, scope, state, inspect, withdraw } = fixture(t)
  const { revision } = inspect()
  const names = tables(db)
  assert.ok(names.length > 0)
  for (const [index, table] of names.entries()) {
    db.exec(`CREATE TEMP TRIGGER deny_withdrawal_${index} BEFORE INSERT ON main.${table}
      BEGIN SELECT RAISE(ABORT, 'synthetic insert failure'); END`)
  }
  assert.throws(() => withdraw(revision), denied)
  assertState(store, 0, [])
  assert.ok(scope.directory.resolve(state.target).permissions.includes('device.read'))
  for (const index of names.keys()) db.exec(`DROP TRIGGER temp.deny_withdrawal_${index}`)
  assert.deepEqual(withdraw(inspect().revision), { generation: 1, memberId: 'viewer', permission: 'device.read' })
})
