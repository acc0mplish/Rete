import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { setImmediate } from 'node:timers/promises'
import test from 'node:test'
import { openStoredDirectory } from '../directory-storage/index.mjs'
import { createSessions } from '../session.mjs'
import { createScenario } from './scenario.mjs'

const start = 1_800_000_000_000
const organizationId = 'synthetic-ldap'
const issuer = 'ldap-test'
const subject = 'synthetic-viewer-01'
const stranger = 'synthetic-stranger-01'
const identity = Object.freeze({ issuer, subject })
const viewer = (roles, enabled = true) => ({ subject, enabled, roles })
const active = viewer(['reader', 'exporter'])
const strangerEntry = { subject: stranger, enabled: true, roles: ['admin'] }

function fixture(t, read) {
  const db = new DatabaseSync(':memory:')
  const scenario = createScenario(db, read)
  t.after(() => {
    scenario.refresh.close()
    db.close()
  })
  return { db, scenario }
}

function sessionsFor(scenario) {
  return createSessions({
    organizationId, directory: scenario.directory, clock: scenario.clock,
    authenticate: req => ({
      organizationId, issuer, subject: req.subject, mfa: false,
      sessionRevision: req.sessionRevision,
    }),
  })
}

test('exposes a frozen synthetic fixture with explicit mapping and empty state', t => {
  const { scenario } = fixture(t, async () => [active, strangerEntry])
  assert.ok(Object.isFrozen(scenario))
  assert.deepEqual(Object.keys(scenario).sort(),
    ['advance', 'clock', 'directory', 'options', 'refresh'])
  assert.equal(scenario.clock(), start)
  assert.equal(scenario.directory.generation(), 0)
  assert.equal(scenario.directory.resolve(identity), null)
  assert.deepEqual(scenario.directory.list(), [])
  const { accounts, ldapMapping } = scenario.options
  assert.ok(Object.isFrozen(accounts) && Object.isFrozen(ldapMapping))
  assert.deepEqual(accounts, [{
    organizationId, id: 'viewer', issuer, subject, label: 'Synthetic LDAP viewer',
    role: 'viewer', source: 'ldap', enabled: true,
    permissions: ['device.read', 'export'], sites: [], groups: [],
  }])
  assert.deepEqual(ldapMapping.permissionsByRole, {
    reader: ['device.read'], exporter: ['export'],
  })
})

test('applies full snapshots immediately, refreshes at 60000ms, and expires after five minutes', async t => {
  let reads = 0
  const { scenario } = fixture(t, async signal => {
    assert.ok(signal instanceof AbortSignal)
    reads++
    return [active, strangerEntry]
  })
  assert.deepEqual(await scenario.refresh.tick(), ['applied'])
  const first = scenario.directory.resolve(identity)
  assert.deepEqual({
    id: first.id, role: first.role, source: first.source,
    permissions: [...first.permissions], syncedAt: first.syncedAt,
  }, {
    id: 'viewer', role: 'viewer', source: 'ldap',
    permissions: ['device.read', 'export'], syncedAt: start,
  })
  assert.equal(reads, 1)
  scenario.advance(59_999)
  assert.deepEqual(await scenario.refresh.tick(), ['deferred'])
  assert.equal(reads, 1)
  scenario.advance(1)
  assert.deepEqual(await scenario.refresh.tick(), ['applied'])
  assert.equal(reads, 2)
  const refreshed = scenario.directory.resolve(identity)
  assert.equal(refreshed.syncedAt, start + 60_000)
  assert.equal(refreshed.revision, first.revision)
  scenario.advance(300_000)
  assert.ok(scenario.directory.resolve(identity))
  scenario.advance(1)
  assert.equal(scenario.directory.resolve(identity), null)
  assert.deepEqual(scenario.directory.list(), [])
  assert.deepEqual(await scenario.refresh.tick(), ['applied'])
  assert.equal(scenario.directory.resolve(identity).syncedAt, start + 360_001)
})

test('discards timed-out, rejected, and late replies without committing partial state', { timeout: 5_000 }, async t => {
  let mode = 'hang'
  let release
  let signal
  const { scenario } = fixture(t, input => {
    signal = input
    if (mode === 'hang') return new Promise(resolve => { release = resolve })
    if (mode === 'reject') return Promise.reject(new Error('synthetic ldap read failed'))
    return Promise.resolve([active])
  })
  const pending = scenario.refresh.tick()
  await setImmediate()
  assert.deepEqual(await pending, ['unavailable'])
  assert.equal(signal.aborted, true)
  release([active])
  await setImmediate()
  scenario.advance(60_000)
  mode = 'reject'
  assert.deepEqual(await scenario.refresh.tick(), ['unavailable'])
  assert.equal(scenario.directory.generation(), 0)
  assert.equal(scenario.directory.resolve(identity), null)
  scenario.advance(60_000)
  mode = 'ok'
  assert.deepEqual(await scenario.refresh.tick(), ['applied'])
  assert.equal(scenario.directory.generation(), 1)
  assert.deepEqual(scenario.directory.resolve(identity).permissions, ['device.read', 'export'])
})

test('narrows mapped roles to the ceiling, ignores admin and strangers, and binds the exact issuer', async t => {
  let entries = [
    viewer(['reader', 'exporter', 'admin', 'member']), strangerEntry,
  ]
  const { scenario } = fixture(t, async () => entries)
  assert.deepEqual(await scenario.refresh.tick(), ['applied'])
  const initial = scenario.directory.resolve(identity)
  assert.deepEqual(initial.permissions, ['device.read', 'export'])
  assert.equal(scenario.directory.resolve({ issuer, subject: stranger }), null)
  assert.equal(scenario.directory.resolve({ issuer: 'other-issuer', subject }), null)
  assert.equal(scenario.directory.resolve({ issuer: 'LDAP-TEST', subject }), null)
  assert.equal(scenario.directory.resolve({ subject }), null)
  scenario.advance(60_000)
  entries = [viewer(['exporter', 'admin'])]
  assert.deepEqual(await scenario.refresh.tick(), ['applied'])
  const exporter = scenario.directory.resolve(identity)
  assert.deepEqual(exporter.permissions, ['export'])
  assert.notEqual(exporter.revision, initial.revision)
  scenario.advance(60_000)
  entries = [viewer(['admin'])]
  assert.deepEqual(await scenario.refresh.tick(), ['applied'])
  assert.deepEqual(scenario.directory.resolve(identity).permissions, [])
  assert.equal(scenario.directory.resolve(identity).role, 'viewer')
})

test('removal, reactivation and disabling invalidate LDAP sessions and rotate the revision', async t => {
  let entries = [active, strangerEntry]
  const { scenario } = fixture(t, async () => entries)
  assert.deepEqual(await scenario.refresh.tick(), ['applied'])
  const sessions = sessionsFor(scenario)
  const login = number => ({ subject, sessionRevision: `synthetic-ldap-login-${number}` })
  const checking = await sessions.open(login(1))
  const waiting = await sessions.open(login(2))
  const current = (await sessions.current(checking)).resolveActor()
  assert.deepEqual(current.permissions, ['device.read', 'export'])
  scenario.advance(60_000)
  entries = [strangerEntry]
  assert.deepEqual(await scenario.refresh.tick(), ['applied'])
  assert.equal(scenario.directory.resolve(identity), null)
  await assert.rejects(sessions.current(checking))
  scenario.advance(60_000)
  entries = [viewer(['reader'])]
  assert.deepEqual(await scenario.refresh.tick(), ['applied'])
  const restored = scenario.directory.resolve(identity)
  assert.deepEqual(restored.permissions, ['device.read'])
  assert.notEqual(restored.revision, current.revision)
  await assert.rejects(sessions.current(waiting))
  const fresh = await sessions.open(login(3))
  assert.equal((await sessions.current(fresh)).resolveActor().id, 'viewer')
  scenario.advance(60_000)
  entries = [viewer(['reader', 'exporter'], false)]
  assert.deepEqual(await scenario.refresh.tick(), ['applied'])
  assert.equal(scenario.directory.resolve(identity), null)
  await assert.rejects(sessions.current(fresh))
})

test('reopening the same database at the generation floor preserves narrowed authority', async t => {
  let entries = [active, strangerEntry]
  const { db, scenario } = fixture(t, async () => entries)
  assert.deepEqual(await scenario.refresh.tick(), ['applied'])
  scenario.advance(60_000)
  entries = [viewer(['reader'])]
  assert.deepEqual(await scenario.refresh.tick(), ['applied'])
  assert.equal(scenario.directory.generation(), 2)
  scenario.refresh.close()
  const reopened = openStoredDirectory(db, scenario.options, { minimumGeneration: 2 })
  assert.equal(reopened.generation(), 2)
  const principal = reopened.resolve(identity)
  assert.equal(principal.id, 'viewer')
  assert.deepEqual(principal.permissions, ['device.read'])
  assert.equal(principal.syncedAt, start + 60_000)
  assert.equal(reopened.resolve({ issuer, subject: stranger }), null)
  assert.throws(() => openStoredDirectory(db, scenario.options, { minimumGeneration: 3 }))
  scenario.advance(300_000)
  assert.ok(reopened.resolve(identity))
  scenario.advance(1)
  assert.equal(reopened.resolve(identity), null)
})
