import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { createRegistry } from './registry.mjs'
import { actorHash } from './registry/receipts.mjs'

const admin = { id: 'admin', label: 'Admin', issuer: 'synthetic', subject: 'admin-subject', role: 'admin', sites: [] }
const other = { ...admin, id: 'other', subject: 'other-subject' }
const viewer = { ...admin, id: 'viewer', subject: 'viewer-subject', role: 'viewer', sites: ['s1'] }
const planned = { id: 'planned', name: 'Planned desk', site: 's1' }
const remote = { id: 'remote', name: 'Remote desk', site: 's2' }
const registered = { id: 'registered', name: 'Registered desk', site: 's1', generation: 1, fingerprint: 'c'.repeat(64) }
const blocked = { reason: 'network', retry: 'blocked' }
const ready = { reason: 'installation', retry: 'ready' }
const cleared = { reason: null, retry: null }
const unavailable = { status: 503, code: 'unavailable' }
const notFound = { status: 404, code: 'not-found' }
const time = '2026-12-28T00:00:01.234Z'

function fixture(t) {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse(time) })
  const directory = mkdtempSync(join(tmpdir(), 'rete-exception-history-'))
  const config = {
    db: join(directory, 'registry.sqlite'),
    organization: { id: 'org', label: 'Organization' },
    sites: [{ id: 's1', label: 'North' }, { id: 's2', label: 'South' }],
    devices: [registered], plannedAssets: [planned, remote], members: [admin, other, viewer],
  }
  const registries = []
  let sql
  t.after(() => {
    sql?.close()
    for (const registry of registries.reverse()) registry.close()
    rmSync(directory, { recursive: true, force: true })
  })
  function open(overrides = {}) {
    const registry = createRegistry({ ...config, ...overrides })
    registries.push(registry)
    return registry
  }
  const registry = open()
  sql = new DatabaseSync(config.db)
  return {
    registry, open, sql,
    audit: () => sql.prepare('SELECT * FROM enrollment_exception_audit ORDER BY ordinal').all(),
    state: () => sql.prepare('SELECT * FROM enrollment_exception ORDER BY id').all(),
  }
}

function detail(registry, member = admin, id = planned.id) {
  return registry.enrollmentException(member, id)
}

function change(registry, current, values, member = admin) {
  return registry.enrollmentException(member, current.id, { revision: current.revision, ...values })
}

function history(registry, member = admin, id = planned.id) {
  return registry.enrollmentExceptionHistory(member, id)
}

function event(action, values, actorId, previousOwnerId, recordedAt = time) {
  return { action, recordedAt, ...values, actorId, previousOwnerId }
}

function expectHistory(registry, member, current, events, hasMore = false) {
  assert.deepEqual(history(registry, member, current.id), {
    scopeRevision: registry.me(member).scopeRevision,
    id: current.id, siteId: current.siteId, revision: current.revision, hasMore, events,
  })
}

test('history caps changes at 20 by ordinal, including tied and backward timestamps', t => {
  const { registry, audit, state } = fixture(t)
  assert.equal(registry.me(admin).enrollmentExceptionHistorySupported, true)
  assert.equal(Object.hasOwn(registry.me(viewer), 'enrollmentExceptionHistorySupported'), false)

  let current = detail(registry)
  expectHistory(registry, admin, current, [])
  const expected = []
  for (let index = 0; index < 20; index += 1) {
    const values = index % 2 === 0 ? blocked : ready
    current = change(registry, current, values)
    expected.unshift(event('save', values, admin.id, index === 0 ? null : admin.id))
  }
  expectHistory(registry, admin, current, expected)

  change(registry, detail(registry, other, remote.id), ready, other)
  detail(registry)
  const earlier = '2026-12-28T00:00:00.123Z'
  t.mock.timers.setTime(Date.parse(earlier))
  current = change(registry, current, blocked, other)
  expected.unshift(event('takeover', blocked, other.id, admin.id, earlier))
  const before = audit()
  const currentState = state()
  expectHistory(registry, other, current, expected.slice(0, 20), true)
  const after = audit()
  assert.deepEqual(after.slice(0, -1), before)
  assert.deepEqual(
    [after.at(-1).id, after.at(-1).action, after.at(-1).actor, after.at(-1).binding],
    [planned.id, 'read', actorHash(other), before.at(-1).binding],
  )
  assert.deepEqual(state(), currentState)
})

test('takeover and third-party clear expose the distinct actor and prior owner', t => {
  const { registry } = fixture(t)
  let current = change(registry, detail(registry), blocked)
  current = change(registry, current, ready, other)
  current = change(registry, current, cleared)
  expectHistory(registry, admin, current, [
    event('clear', ready, admin.id, other.id),
    event('takeover', ready, other.id, admin.id),
    event('save', blocked, admin.id, null),
  ])
  current = change(registry, current, blocked, other)
  expectHistory(registry, other, current, [
    event('save', blocked, other.id, null),
    event('clear', ready, admin.id, other.id),
    event('takeover', ready, other.id, admin.id),
    event('save', blocked, admin.id, null),
  ])
})

test('same-ID administrator replacement redacts old identities and keeps system invalidation', t => {
  const { registry, open, audit } = fixture(t)
  let current = change(registry, detail(registry), blocked, other)
  current = change(registry, current, ready)
  const replacement = { ...admin, subject: 'replacement-subject' }
  const restarted = open({ members: [replacement, other, viewer] })
  const invalidated = detail(restarted, replacement)
  assert.notEqual(invalidated.revision, current.revision)
  const before = audit()
  assert.throws(() => history(registry), { status: 403, code: 'forbidden' })
  assert.deepEqual(audit(), before)
  current = change(restarted, invalidated, blocked, replacement)
  expectHistory(restarted, replacement, current, [
    event('save', blocked, admin.id, null),
    event('invalidate', ready, null, null),
    event('takeover', ready, null, other.id),
    event('save', blocked, other.id, null),
  ])
})

test('rebound asset hides old history and rejects a stale registry handle', t => {
  const { registry, open, audit } = fixture(t)
  change(registry, detail(registry), blocked)
  const restarted = open({ plannedAssets: [{ ...planned, site: remote.site }, remote] })
  const before = audit()
  assert.equal(before.at(-1).action, 'invalidate')
  assert.throws(() => history(registry), { status: 409, code: 'stale-enrollment-exception' })
  assert.deepEqual(audit(), before)
  let current = detail(restarted)
  assert.equal(current.siteId, remote.site)
  expectHistory(restarted, admin, current, [])
  current = change(restarted, current, ready)
  expectHistory(restarted, admin, current, [event('save', ready, admin.id, null)])
})

test('unauthorized members and non-planned targets leave state and audit untouched', t => {
  const { registry, audit, state } = fixture(t)
  change(registry, detail(registry), blocked)
  const before = [state(), audit()]
  assert.throws(() => history(registry, null), { status: 401, code: 'unauthenticated' })
  assert.throws(() => history(registry, { ...viewer, role: 'admin' }), { status: 403, code: 'forbidden' })
  assert.throws(() => history(registry, { ...admin, subject: other.subject }),
    { status: 403, code: 'no-membership' })
  for (const id of [registered.id, 'missing']) {
    assert.throws(() => history(registry, admin, id), notFound)
  }
  assert.deepEqual([state(), audit()], before)
})

test('a suppressed history read audit fails closed and can be retried', t => {
  const { registry, sql, audit, state } = fixture(t)
  const current = change(registry, detail(registry), blocked)
  const before = [state(), audit()]
  sql.exec(`
    CREATE TRIGGER suppress_history_read_audit BEFORE INSERT ON enrollment_exception_audit
    WHEN NEW.action = 'read'
    BEGIN SELECT RAISE(IGNORE); END;
  `)
  assert.throws(() => history(registry), unavailable)
  assert.deepEqual([state(), audit()], before)
  sql.exec('DROP TRIGGER suppress_history_read_audit')
  expectHistory(registry, admin, current, [event('save', blocked, admin.id, null)])
})

for (const [label, mutation] of [
  ['deletes', 'DELETE FROM enrollment_exception_audit WHERE ordinal = NEW.ordinal'],
  ['rewrites', "UPDATE enrollment_exception_audit SET actor = 'system' WHERE ordinal = NEW.ordinal"],
]) {
  test(`history fails closed when a trigger ${label} its read audit`, t => {
    const { registry, sql, audit, state } = fixture(t)
    const current = change(registry, detail(registry), blocked)
    const before = [state(), audit()]
    sql.exec(`
      CREATE TRIGGER corrupt_history_read_audit AFTER INSERT ON enrollment_exception_audit
      WHEN NEW.action = 'read'
      BEGIN ${mutation}; END;
    `)
    assert.throws(() => history(registry), unavailable)
    assert.deepEqual([state(), audit()], before)
    sql.exec('DROP TRIGGER corrupt_history_read_audit')
    expectHistory(registry, admin, current, [event('save', blocked, admin.id, null)])
    assert.deepEqual(state(), before[0])
    assert.deepEqual(audit().slice(0, -1), before[1])
    assert.equal(audit().at(-1).actor, actorHash(admin))
    assert.equal(audit().at(-1).action, 'read')
  })
}

for (const [label, trigger] of [
  ['its audit insert deletes the new row', `
    AFTER INSERT ON enrollment_exception_audit WHEN NEW.action = 'invalidate'
    BEGIN DELETE FROM enrollment_exception_audit WHERE ordinal = NEW.ordinal; END
  `],
  ['its audit insert rewrites the new row', `
    AFTER INSERT ON enrollment_exception_audit WHEN NEW.action = 'invalidate'
    BEGIN UPDATE enrollment_exception_audit SET reason = 'installation'
      WHERE ordinal = NEW.ordinal; END
  `],
  ['its state update deletes the audit row', `
    AFTER UPDATE ON enrollment_exception WHEN OLD.owner_id IS NOT NULL AND NEW.owner_id IS NULL
    BEGIN DELETE FROM enrollment_exception_audit WHERE id = NEW.id AND action = 'invalidate'; END
  `],
]) {
  test(`restart rolls back owner invalidation when ${label}`, t => {
    const { registry, open, sql, audit, state } = fixture(t)
    const current = change(registry, detail(registry), blocked)
    const admins = () => sql.prepare('SELECT * FROM enrollment_exception_admin ORDER BY id').all()
    const before = [state(), audit(), admins()]
    const overrides = { members: [other, viewer] }
    sql.exec(`CREATE TRIGGER corrupt_invalidation ${trigger};`)
    assert.throws(() => open(overrides), unavailable)
    assert.deepEqual([state(), audit(), admins()], before)

    sql.exec('DROP TRIGGER corrupt_invalidation')
    const restarted = open(overrides)
    const after = audit()
    assert.deepEqual(after.slice(0, -1), before[1])
    assert.equal(after.at(-1).action, 'invalidate')
    assert.equal(after.at(-1).actor, 'system')
    const invalidated = detail(restarted, other)
    assert.notEqual(invalidated.revision, current.revision)
    assert.deepEqual([invalidated.reason, invalidated.retry, invalidated.ownerId, invalidated.changedAt],
      [null, null, null, null])
    expectHistory(restarted, other, invalidated, [
      event('invalidate', blocked, null, null),
      event('save', blocked, null, null),
    ])
  })
}

for (const [label, action, assignments, parameters = []] of [
  ['a save actor different from its owner', 'save', 'actor = ?', [actorHash(other)]],
  ['an incomplete previous owner pair', 'clear', 'previous_owner_hash = NULL'],
  ['a forged previous owner on the first save', 'save',
    'previous_owner_id = ?, previous_owner_hash = ?', [other.id, actorHash(other)]],
  ['an invalid timestamp', 'save', "recorded_at = '2026-12-28T00:00:01Z'"],
  ['an expanded-year timestamp', 'clear', "recorded_at = '+010000-01-01T00:00:00.000Z'"],
  ['an invalid enum', 'save', "retry = 'unknown'"],
  ['a clear with the wrong prior reason', 'clear', "reason = 'approval'"],
  ['a clear with the wrong prior retry', 'clear', "retry = 'scheduled'"],
  ['a clear with a forged owner and matching previous owner', 'clear',
    'owner_id = ?, owner_hash = ?, previous_owner_id = ?, previous_owner_hash = ?',
    [other.id, actorHash(other), other.id, actorHash(other)]],
  ['an invalidation with the wrong prior reason', 'invalidate', "reason = 'approval'"],
  ['an invalidation with the wrong prior retry', 'invalidate', "retry = 'scheduled'"],
  ['an invalidation with a non-system actor', 'invalidate', 'actor = ?', [actorHash(other)]],
]) {
  test(`history rejects ${label} and rolls back its read audit`, t => {
    const { registry, open, sql, audit, state } = fixture(t)
    const saved = change(registry, detail(registry), blocked)
    let handle = registry
    if (action === 'clear') change(registry, saved, cleared, other)
    if (action === 'invalidate') handle = open({ members: [other, viewer] })
    const result = sql.prepare(`
      UPDATE enrollment_exception_audit SET ${assignments} WHERE id = ? AND action = ?
    `).run(...parameters, planned.id, action)
    assert.equal(result.changes, 1)
    const before = [state(), audit()]
    assert.throws(() => history(handle, other), unavailable)
    assert.deepEqual([state(), audit()], before)
  })
}

test('history rejects a current hash with the same forged owner ID across save and clear', t => {
  const { registry, sql, audit, state } = fixture(t)
  const saved = change(registry, detail(registry), blocked)
  change(registry, saved, cleared, other)
  assert.equal(sql.prepare(`
    UPDATE enrollment_exception_audit
    SET owner_id = ?, previous_owner_id = CASE WHEN action = 'clear' THEN ? ELSE NULL END
    WHERE id = ? AND action IN ('save', 'clear')
  `).run(other.id, other.id, planned.id).changes, 2)
  const before = [state(), audit()]
  assert.throws(() => history(registry), unavailable)
  assert.deepEqual([state(), audit()], before)
})

test('history rejects a malformed removed owner ID shared by save and invalidate and rolls back its read audit', t => {
  const { registry, open, sql, audit, state } = fixture(t)
  change(registry, detail(registry), blocked)
  const restarted = open({ members: [other, viewer] })
  expectHistory(restarted, other, detail(restarted, other), [
    event('invalidate', blocked, null, null),
    event('save', blocked, null, null),
  ])
  assert.equal(sql.prepare(`
    UPDATE enrollment_exception_audit
    SET owner_id = ?1, previous_owner_id = CASE WHEN action = 'invalidate' THEN ?1 ELSE NULL END
    WHERE id = ?2 AND action IN ('save', 'invalidate')
  `).run('invalid/id', planned.id).changes, 2)
  const before = [state(), audit()]
  assert.throws(() => history(restarted, other), unavailable)
  assert.deepEqual([state(), audit()], before)
})

test('history checks the previous owner hash on the unreturned 21st event', t => {
  const { registry, sql, audit, state } = fixture(t)
  let current = change(registry, detail(registry), blocked, other)
  for (let index = 0; index < 21; index += 1) {
    current = change(registry, current, ready)
  }
  const takeover = audit().filter(row => row.action === 'save')[1]
  assert.equal(history(registry).hasMore, true)
  assert.equal(sql.prepare(`
    UPDATE enrollment_exception_audit SET previous_owner_id = ? WHERE ordinal = ?
  `).run(admin.id, takeover.ordinal).changes, 1)
  const before = [state(), audit()]
  assert.throws(() => history(registry), unavailable)
  assert.deepEqual([state(), audit()], before)
})

test('the unreturned 21st event must agree with the 20th event’s previous owner', t => {
  const { registry, sql, audit, state } = fixture(t)
  let current = detail(registry)
  for (let index = 0; index < 21; index += 1) {
    current = change(registry, current, blocked, index === 0 ? other : admin)
  }
  const saves = audit().filter(row => row.action === 'save')
  assert.equal(history(registry).hasMore, true)
  assert.equal(sql.prepare(`
    UPDATE enrollment_exception_audit SET previous_owner_id = ?, previous_owner_hash = ?
    WHERE ordinal = ?
  `).run(admin.id, actorHash(admin), saves[1].ordinal).changes, 1)
  const before = [state(), audit()]
  assert.throws(() => history(registry), unavailable)
  assert.deepEqual([state(), audit()], before)
})

test('history rejects a valid-looking latest save that disagrees with current state', t => {
  const { registry, sql, audit, state } = fixture(t)
  change(registry, detail(registry), blocked)
  assert.equal(sql.prepare(`
    UPDATE enrollment_exception_audit SET reason = ? WHERE id = ? AND action = 'save'
  `).run(ready.reason, planned.id).changes, 1)
  const before = [state(), audit()]
  assert.throws(() => history(registry), unavailable)
  assert.deepEqual([state(), audit()], before)
})
