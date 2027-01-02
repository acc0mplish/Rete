import test from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { createTeamDirectory, isDirectoryDeleted } from './registry/team-directory.mjs'

const DAY = 24 * 60 * 60 * 1000
const RECOVERY = 7 * DAY
const VERSION = /^[0-9a-f]{64}$/
const BINDING_A = '0b6f8a0e-6d5a-4f0a-9f43-4a0e3b0a1c11'
const BINDING_B = '6c0c4f9e-2a51-4c33-8b8e-4c8e7f0a9d22'
const BINDING_C = 'c7a3f9d2-5b64-4e18-a2b6-9d1e4f7a3c33'

const device = (id, binding, overrides = {}) => ({ id, site: 'site-a', generation: 2, binding, ...overrides })

function harness({
  env = '1', devices = [device('dev-1', BINDING_A), device('dev-2', BINDING_B)],
  admin = true, allowed = ['site-a'], revision = 'a'.repeat(64), grants = false,
  checkActiveBinding: check,
} = {}) {
  process.env.RETE_TEAM_DIRECTORY = env
  const db = new DatabaseSync(':memory:')
  const store = new Map(devices.map(saved => [saved.id, { ...saved }]))
  const active = new Set(store.values().map(saved => saved.binding))
  const checkActiveBinding = check ?? (saved => active.has(saved.binding))
  const member = { admin, allowed: new Set(allowed), revision, configured: { id: 'org-1' } }
  const scope = value => value
  const transact = callback => {
    db.exec('BEGIN IMMEDIATE')
    try {
      const result = callback()
      db.exec('COMMIT')
      return result
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
  }
  const readScopedDevices = sites => [...store.values()]
    .filter(saved => sites.has(saved.site)).map(saved => ({ ...saved }))
  if (grants) {
    db.exec(`
      CREATE TEMP TABLE team_book_grant (
        grant_id TEXT PRIMARY KEY,
        team_id TEXT NOT NULL,
        id TEXT NOT NULL,
        site_id TEXT NOT NULL,
        generation INTEGER NOT NULL,
        binding TEXT NOT NULL
      ) STRICT;
    `)
  }
  const directory = createTeamDirectory({
    db, scope, transact, organizationId: 'org-1', readScopedDevices, checkActiveBinding,
  })
  return { db, store, active, member, directory }
}

function assertFail(callback, status, code) {
  assert.throws(callback, error => {
    assert.equal(error.status, status)
    if (code !== undefined) assert.equal(error.code, code)
    return true
  })
}

async function withClock(callback) {
  const original = Date.now
  let now = 1_750_000_000_000
  Date.now = () => now
  try {
    await callback({
      get: () => now,
      set: value => { now = value },
      advance: milliseconds => { now += milliseconds },
    })
  } finally {
    Date.now = original
  }
}

const item = (result, id) => result.items.find(entry => entry.id === id)

test('feature is disabled without explicit opt-in and performs no writes', () => {
  const h = harness({ env: '0' })
  assert.equal(isDirectoryDeleted(h.db, h.store.get('dev-1')), false)
  assertFail(() => h.directory(h.member, undefined), 404, 'not-found')
  assertFail(() => h.directory(h.member, { action: 'delete', id: 'dev-1', version: '0'.repeat(64) }),
    404, 'not-found')
  const tables = h.db.prepare(
    "SELECT count(*) AS count FROM sqlite_master WHERE name LIKE 'team_directory_%'",
  ).get().count
  assert.equal(tables, 0)
  // Re-enable after a delete and then disable: reads and writes stay off.
  process.env.RETE_TEAM_DIRECTORY = '1'
  const before = h.directory(h.member, undefined)
  const deleted = h.directory(h.member, {
    action: 'delete', id: 'dev-1', version: item(before, 'dev-1').version,
  })
  assert.equal(item(deleted, 'dev-1').deleted, true)
  process.env.RETE_TEAM_DIRECTORY = '0'
  assert.equal(isDirectoryDeleted(h.db, h.store.get('dev-1')), false)
  assertFail(() => h.directory(h.member, undefined), 404, 'not-found')
  assertFail(() => h.directory(h.member, { action: 'restore', id: 'dev-1', version: '0'.repeat(64) }),
    404, 'not-found')
  const auditRows = h.db.prepare('SELECT count(*) AS count FROM team_directory_audit').get().count
  assert.equal(auditRows, 1)
})

test('GET lists active bound devices for admins only with stable versions', () => {
  const h = harness()
  assertFail(() => h.directory({ ...h.member, admin: false }, undefined), 403, 'forbidden')
  const first = h.directory(h.member, undefined)
  assert.deepEqual(first.audit, [])
  assert.deepEqual(first.items.map(entry => entry.id), ['dev-1', 'dev-2'])
  for (const entry of first.items) {
    assert.equal(entry.site, 'site-a')
    assert.equal(entry.generation, 2)
    assert.equal(entry.deleted, false)
    assert.equal(entry.recoverUntil, null)
    assert.match(entry.version, VERSION)
  }
  const second = h.directory(h.member, undefined)
  assert.deepEqual(second, first)
  assert.equal(isDirectoryDeleted(h.db, h.store.get('dev-1')), false)
})

test('delete revokes shares for the exact binding, audits, and keeps the enrollment', async () => {
  await withClock(clock => {
    const h = harness({ grants: true })
    const grant = h.db.prepare(`
      INSERT INTO temp.team_book_grant (grant_id, team_id, id, site_id, generation, binding)
      VALUES (?, ?, ?, ?, ?, ?)
    `)
    grant.run('grant-a', 'team-1', 'dev-1', 'site-a', 2, BINDING_A)
    grant.run('grant-b', 'team-1', 'dev-2', 'site-a', 2, BINDING_B)

    const before = h.directory(h.member, undefined)
    const version = item(before, 'dev-1').version
    // Wrong version is rejected without mutating anything.
    assertFail(() => h.directory(h.member, { action: 'delete', id: 'dev-1', version: 'f'.repeat(64) }),
      409, 'stale-team-directory')
    assert.equal(h.directory(h.member, undefined).audit.length, 0)

    const result = h.directory(h.member, { action: 'delete', id: 'dev-1', version })
    const deleted = item(result, 'dev-1')
    assert.equal(deleted.deleted, true)
    assert.equal(deleted.recoverUntil, clock.get() + RECOVERY)
    assert.notEqual(deleted.version, version)
    assert.match(deleted.version, VERSION)
    assert.equal(item(result, 'dev-2').deleted, false)
    assert.deepEqual(result.audit, [{ id: 'dev-1', action: 'delete', at: clock.get() }])

    const remaining = h.db.prepare('SELECT grant_id FROM temp.team_book_grant ORDER BY grant_id').all()
    assert.deepEqual(remaining.map(row => row.grant_id), ['grant-b'])
    assert.equal(isDirectoryDeleted(h.db, h.store.get('dev-1')), true)
    assert.equal(isDirectoryDeleted(h.db, h.store.get('dev-2')), false)
    // The device enrollment itself is untouched.
    assert.equal(h.store.has('dev-1'), true)

    // Old pre-delete version and repeated delete are stale; so is restore with the old version.
    assertFail(() => h.directory(h.member, { action: 'delete', id: 'dev-1', version }),
      409, 'stale-team-directory')
    assertFail(() => h.directory(h.member, { action: 'restore', id: 'dev-1', version }),
      409, 'stale-team-directory')

    const restored = h.directory(h.member, { action: 'restore', id: 'dev-1', version: deleted.version })
    const active = item(restored, 'dev-1')
    assert.equal(active.deleted, false)
    assert.equal(active.recoverUntil, null)
    assert.notEqual(active.version, deleted.version)
    assert.notEqual(active.version, version)
    assert.deepEqual(restored.audit, [
      { id: 'dev-1', action: 'delete', at: clock.get() },
      { id: 'dev-1', action: 'restore', at: clock.get() },
    ])
    // Restoring does not recreate any revoked share.
    assert.deepEqual(
      h.db.prepare('SELECT grant_id FROM temp.team_book_grant ORDER BY grant_id').all().map(row => row.grant_id),
      ['grant-b'],
    )
    // The version from before the restore is now stale.
    assertFail(() => h.directory(h.member, { action: 'delete', id: 'dev-1', version: deleted.version }),
      409, 'stale-team-directory')
    const redeleted = h.directory(h.member, { action: 'delete', id: 'dev-1', version: active.version })
    assert.equal(item(redeleted, 'dev-1').deleted, true)
  })
})

test('recovery deadline is exclusive: expired tombstones are never read or resurfaced', async () => {
  await withClock(clock => {
    const h = harness({ devices: [device('dev-1', BINDING_A), device('dev-2', BINDING_B)] })
    const start = clock.get()
    const initial = h.directory(h.member, undefined)
    const first = h.directory(h.member, {
      action: 'delete', id: 'dev-1', version: item(initial, 'dev-1').version,
    })
    const firstDeleted = item(first, 'dev-1')
    assert.equal(firstDeleted.recoverUntil, start + RECOVERY)

    // One millisecond before the deadline recovery is still allowed.
    clock.set(start + RECOVERY - 1)
    const beforeDeadline = h.directory(h.member, undefined)
    assert.equal(item(beforeDeadline, 'dev-1').deleted, true)
    const restored = h.directory(h.member, {
      action: 'restore', id: 'dev-1', version: item(beforeDeadline, 'dev-1').version,
    })
    assert.equal(item(restored, 'dev-1').deleted, false)

    // Delete again, then cross the deadline for a different device.
    clock.set(start + 1000)
    const del2 = h.directory(h.member, {
      action: 'delete', id: 'dev-2', version: item(h.directory(h.member, undefined), 'dev-2').version,
    })
    const dev2Version = item(del2, 'dev-2').version
    clock.set(start + 1000 + RECOVERY)
    const expired = h.directory(h.member, undefined)
    assert.equal(item(expired, 'dev-2'), undefined)
    assert.equal(item(expired, 'dev-1').deleted, false)
    assert.equal(isDirectoryDeleted(h.db, h.store.get('dev-2')), true)
    assertFail(() => h.directory(h.member, { action: 'restore', id: 'dev-2', version: dev2Version }),
      409, 'stale-team-directory')
    assertFail(() => h.directory(h.member, { action: 'delete', id: 'dev-2', version: dev2Version }),
      409, 'stale-team-directory')
    // Still not active and still absent after the failed commands.
    assert.equal(item(h.directory(h.member, undefined), 'dev-2'), undefined)
  })
})

test('version is bound to scope revision and current device binding', async () => {
  await withClock(() => {
    const h = harness()
    const first = item(h.directory(h.member, undefined), 'dev-1')
    assert.match(first.version, VERSION)

    // Scope revision rotates versions and invalidates old commands.
    h.member.revision = 'b'.repeat(64)
    const rotated = item(h.directory(h.member, undefined), 'dev-1')
    assert.notEqual(rotated.version, first.version)
    assertFail(() => h.directory(h.member, { action: 'delete', id: 'dev-1', version: first.version }),
      409, 'stale-team-directory')
    const deleted = h.directory(h.member, { action: 'delete', id: 'dev-1', version: rotated.version })
    assert.equal(item(deleted, 'dev-1').deleted, true)

    // A rebound device has a new binding: the old tombstone does not hide it.
    const dev2 = item(h.directory(h.member, undefined), 'dev-2')
    const del2 = h.directory(h.member, { action: 'delete', id: 'dev-2', version: dev2.version })
    assert.equal(item(del2, 'dev-2').deleted, true)
    h.store.get('dev-2').binding = BINDING_C
    h.store.get('dev-2').generation = 3
    h.active.delete(BINDING_B)
    h.active.add(BINDING_C)
    const rebound = h.directory(h.member, undefined)
    const current = item(rebound, 'dev-2')
    assert.equal(current.deleted, false)
    assert.equal(current.recoverUntil, null)
    assert.equal(current.generation, 3)
    assert.notEqual(current.version, del2.items.find(entry => entry.id === 'dev-2').version)
    // Old binding tombstone still applies to the old binding only.
    assert.equal(isDirectoryDeleted(h.db, { id: 'dev-2', site: 'site-a', generation: 2, binding: BINDING_B }), true)
    assert.equal(isDirectoryDeleted(h.db, h.store.get('dev-2')), false)
  })
})

test('current binding, scope membership, and command shape are enforced', () => {
  const h = harness({
    devices: [device('dev-1', BINDING_A), device('dev-2', BINDING_B, { site: 'site-b' })],
  })
  const version = item(h.directory(h.member, undefined), 'dev-1').version

  // Device outside the current allowed scope is not found.
  assertFail(() => h.directory(h.member, { action: 'delete', id: 'dev-2', version: '0'.repeat(64) }),
    404, 'not-found')
  // Non-admin mutations are forbidden.
  assertFail(() => h.directory({ ...h.member, admin: false },
    { action: 'delete', id: 'dev-1', version }), 403, 'forbidden')
  // Binding that is no longer active fails stale without writing.
  h.active.delete(BINDING_A)
  assertFail(() => h.directory(h.member, { action: 'delete', id: 'dev-1', version }), 409, 'stale-team-directory')
  assert.equal(item(h.directory(h.member, undefined), 'dev-1').deleted, false)
  assert.deepEqual(h.directory(h.member, undefined).audit, [])
  h.active.add(BINDING_A)

  // Missing scope revision is rejected.
  assertFail(() => h.directory({ ...h.member, revision: '' }, undefined), 428, 'scope-revision-required')

  // Malformed command bodies.
  for (const body of [
    null,
    {},
    { action: 'purge', id: 'dev-1', version },
    { action: 'delete', id: 'dev-1', version, extra: true },
    { action: 'delete', id: 'dev-1', version: 'short' },
    { action: 'delete', id: 'bad id!', version },
  ]) {
    assertFail(() => h.directory(h.member, body), 400, 'invalid-query')
  }
})

test('active binding guard: void success writes, explicit false and throws reject without writing', () => {
  let voidCalls = 0
  const ok = harness({ checkActiveBinding: () => { voidCalls++ } })
  const okVersion = item(ok.directory(ok.member, undefined), 'dev-1').version
  const deleted = ok.directory(ok.member, { action: 'delete', id: 'dev-1', version: okVersion })
  assert.equal(voidCalls, 1)
  assert.equal(item(deleted, 'dev-1').deleted, true)
  assert.equal(deleted.audit.length, 1)
  assert.equal(deleted.audit[0].id, 'dev-1')
  assert.equal(deleted.audit[0].action, 'delete')

  const rejecting = harness({ checkActiveBinding: () => false })
  const rejectVersion = item(rejecting.directory(rejecting.member, undefined), 'dev-1').version
  assertFail(() => rejecting.directory(rejecting.member,
    { action: 'delete', id: 'dev-1', version: rejectVersion }), 409, 'stale-team-directory')
  assert.equal(item(rejecting.directory(rejecting.member, undefined), 'dev-1').deleted, false)
  assert.deepEqual(rejecting.directory(rejecting.member, undefined).audit, [])
  assert.equal(isDirectoryDeleted(rejecting.db, rejecting.store.get('dev-1')), false)

  const boom = new Error('binding lookup failed')
  const throwing = harness({ checkActiveBinding: () => { throw boom } })
  const throwVersion = item(throwing.directory(throwing.member, undefined), 'dev-1').version
  assert.throws(() => throwing.directory(throwing.member,
    { action: 'delete', id: 'dev-1', version: throwVersion }), error => error === boom)
  assert.equal(item(throwing.directory(throwing.member, undefined), 'dev-1').deleted, false)
  assert.deepEqual(throwing.directory(throwing.member, undefined).audit, [])
  assert.equal(isDirectoryDeleted(throwing.db, throwing.store.get('dev-1')), false)
})

test('tombstones and audit persist across directory instances', async () => {
  await withClock(clock => {
    const h = harness()
    const first = h.directory(h.member, undefined)
    const deleted = h.directory(h.member, {
      action: 'delete', id: 'dev-1', version: item(first, 'dev-1').version,
    })
    const deletedItem = item(deleted, 'dev-1')
    const deleteAudit = deleted.audit.find(entry => entry.action === 'delete')
    assert.equal(deleteAudit.at, clock.get())
    assert.equal(deletedItem.recoverUntil, deleteAudit.at + RECOVERY)

    let transactCount = 0
    const second = createTeamDirectory({
      db: h.db,
      scope: value => value,
      transact: callback => {
        transactCount++
        return callback()
      },
      organizationId: 'org-1',
      readScopedDevices: () => [...h.store.values()].map(saved => ({ ...saved })),
      checkActiveBinding: saved => h.active.has(saved.binding),
    })
    const reloaded = second(h.member, undefined)
    assert.equal(item(reloaded, 'dev-1').deleted, true)
    assert.equal(item(reloaded, 'dev-1').recoverUntil, deleteAudit.at + RECOVERY)
    assert.equal(item(reloaded, 'dev-1').recoverUntil, deletedItem.recoverUntil)
    assert.equal(reloaded.audit.length, 1)
    assert.equal(reloaded.audit[0].action, 'delete')
    assert.equal(reloaded.audit[0].at, deleteAudit.at)
    assert.equal(transactCount, 1)
    assert.equal(isDirectoryDeleted(h.db, h.store.get('dev-1')), true)
  })
})
