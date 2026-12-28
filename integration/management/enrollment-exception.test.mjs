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
const candidate = { id: planned.id, spkiSha256: 'a'.repeat(64) }
const empty = { reason: null, retry: null, ownerId: null, changedAt: null }
const blocked = { reason: 'network', retry: 'blocked' }
const ready = { reason: 'installation', retry: 'ready' }
const cleared = { reason: null, retry: null }
const stale = { status: 409, code: 'stale-enrollment-exception' }
const notFound = { status: 404, code: 'not-found' }

function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), 'rete-enrollment-exception-'))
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
    state: () => sql.prepare('SELECT * FROM enrollment_exception ORDER BY id').all(),
    audit: () => sql.prepare('SELECT * FROM enrollment_exception_audit ORDER BY rowid').all(),
  }
}

function read(registry, member = admin, id = planned.id) {
  return registry.enrollmentException(member, id)
}

function write(registry, current, values, member = admin) {
  return registry.enrollmentException(member, current.id, { revision: current.revision, ...values })
}

function expectState(registry, member, result, expected, asset = planned) {
  assert.match(result.revision, /^[0-9a-f]{64}$/)
  assert.deepEqual(result, {
    scopeRevision: registry.me(member).scopeRevision,
    id: asset.id, siteId: asset.site, revision: result.revision, ...expected,
  })
}

test('candidate-free planned asset supports durable save, explicit takeover, stale rejection and clear', t => {
  const { registry, open, sql, audit } = fixture(t)
  assert.equal(registry.me(admin).enrollmentExceptionSupported, true)
  assert.equal(Object.hasOwn(registry.me(viewer), 'enrollmentExceptionSupported'), false)
  const initial = read(registry)
  expectState(registry, admin, initial, empty)
  assert.throws(() => write(registry, initial, cleared), stale)
  const saved = write(registry, initial, blocked)
  assert.notEqual(saved.revision, initial.revision)
  assert.match(saved.changedAt, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/)
  assert.equal(new Date(saved.changedAt).toISOString(), saved.changedAt)
  expectState(registry, admin, saved, { ...blocked, ownerId: admin.id, changedAt: saved.changedAt })

  const restarted = open()
  const observed = read(restarted, other)
  expectState(restarted, other, observed, { ...blocked, ownerId: admin.id, changedAt: saved.changedAt })
  assert.equal(observed.revision, saved.revision)
  const takeover = write(restarted, observed, ready, other)
  expectState(restarted, other, takeover, { ...ready, ownerId: other.id, changedAt: takeover.changedAt })
  assert.throws(() => write(registry, saved, blocked), stale)
  const removed = write(registry, takeover, cleared)
  expectState(registry, admin, removed, empty)
  assert.equal(new Set([initial, saved, takeover, removed].map(row => row.revision)).size, 4)
  assert.throws(() => write(restarted, removed, cleared), stale)

  const entries = audit()
  assert.deepEqual(entries.map(({ id, action, actor }) => [id, action, actor]), [
    [planned.id, 'read', actorHash(admin)], [planned.id, 'save', actorHash(admin)],
    [planned.id, 'read', actorHash(other)], [planned.id, 'save', actorHash(other)],
    [planned.id, 'clear', actorHash(admin)],
  ])
  assert.equal(entries[1].owner_id, admin.id)
  assert.equal(entries[3].owner_id, other.id)
  assert.equal(entries[3].previous_owner_id, admin.id)
  assert.equal(entries[3].previous_owner_hash, actorHash(admin))
  assert.ok(entries[1].binding)
  assert.equal(entries[4].binding, entries[1].binding)
  assert.deepEqual(
    [entries[4].reason, entries[4].retry, entries[4].owner_id],
    [ready.reason, ready.retry, other.id],
  )
  assert.equal(entries[1].recorded_at, saved.changedAt)
  for (const table of ['enrollment_exception', 'enrollment_exception_audit']) {
    assert.equal(sql.prepare('SELECT strict FROM pragma_table_list WHERE name = ?').get(table).strict, 1)
  }
  assert.deepEqual(registry.onboarding(admin, new URLSearchParams({ stage: 'planned' })).items.map(row => row.id),
    [planned.id, remote.id])
})

test('rejects unauthorized identities, non-planned devices and invalid command shapes', t => {
  const { registry, audit, state } = fixture(t)
  const initial = read(registry)
  const command = { revision: initial.revision, ...blocked }
  const before = [state(), audit()]
  for (const body of [undefined, command]) {
    for (const [member, error] of [
      [null, { status: 401, code: 'unauthenticated' }],
      [{ ...viewer, role: 'admin' }, { status: 403, code: 'forbidden' }],
      [{ ...admin, subject: other.subject }, { status: 403, code: 'no-membership' }],
    ]) {
      assert.throws(() => registry.enrollmentException(member, planned.id, body), error)
    }
    for (const id of [registered.id, 'missing']) {
      assert.throws(() => registry.enrollmentException(admin, id, body), notFound)
    }
  }
  for (const body of [
    null, [], {}, { revision: initial.revision, reason: blocked.reason },
    { ...command, note: 'synthetic free text' }, { ...command, ownerId: other.id },
    { ...command, revision: 'A'.repeat(64) }, { ...command, reason: 'unknown' },
    { ...command, retry: 'unknown' }, { ...command, reason: null }, { ...command, retry: null },
  ]) {
    assert.throws(() => registry.enrollmentException(admin, planned.id, body),
      { status: 400, code: 'invalid-enrollment-exception' })
  }
  assert.deepEqual([state(), audit()], before)
})

test('removal and re-add reject old handles and never revive an exception', t => {
  const { registry, open, audit } = fixture(t)
  const saved = write(registry, read(registry), blocked)
  const originalBinding = audit().at(-1).binding
  const removed = open({ plannedAssets: [] })
  assert.equal(Object.hasOwn(removed.me(admin), 'enrollmentExceptionSupported'), false)
  assert.throws(() => read(removed), notFound)
  assert.throws(() => read(registry), notFound)
  assert.throws(() => write(registry, saved, ready), notFound)

  const added = open()
  const current = read(added)
  expectState(added, admin, current, empty)
  assert.notEqual(current.revision, saved.revision)
  assert.throws(() => read(registry), stale)
  assert.throws(() => write(registry, current, ready), stale)
  const [, , invalidated, readAgain] = audit()
  assert.equal(invalidated.binding, originalBinding)
  assertInvalidated(invalidated)
  assert.notEqual(readAgain.binding, originalBinding)
})

function assertInvalidated(entry, owner = admin) {
  assert.deepEqual(
    [entry.id, entry.action, entry.actor, entry.reason, entry.retry, entry.owner_id],
    [planned.id, 'invalidate', 'system', blocked.reason, blocked.retry, owner.id],
  )
}

test('a different organization cannot open the same registry or reuse its exception', t => {
  const { registry, open, audit, state } = fixture(t)
  write(registry, read(registry), blocked)
  const before = [state(), audit()]
  assert.throws(() => open({ organization: { id: 'new-org', label: 'New organization' } }),
    { status: 400, code: 'organization-mismatch' })
  assert.deepEqual([state(), audit()], before)
})

test('a planned ID that becomes registered rejects exceptions through both handles', t => {
  const { registry, open, audit } = fixture(t)
  const saved = write(registry, read(registry), blocked)
  const activated = open({
    devices: [registered, { ...registered, id: planned.id, fingerprint: 'd'.repeat(64) }],
    plannedAssets: [remote],
  })
  for (const handle of [registry, activated]) {
    assert.throws(() => read(handle), notFound)
    assert.throws(() => write(handle, saved, ready), notFound)
  }
  assert.equal(audit().length, 3)
  assertInvalidated(audit().at(-1))
})

for (const [label, overrides] of [
  ['site change', { plannedAssets: [{ ...planned, site: 's2' }, remote] }],
  ['name change', { plannedAssets: [{ ...planned, name: 'Replacement desk' }, remote] }],
  ['candidate addition', { enrollmentCandidates: [candidate] }],
  ['candidate key rotation', { enrollmentCandidates: [{ ...candidate, spkiSha256: 'b'.repeat(64) }] }],
  ['candidate removal', { enrollmentCandidates: [] }],
]) {
  test(`${label} invalidates the previous binding and hides candidate digests from exception audit`, t => {
    const { registry, open, audit } = fixture(t)
    const previous = ['candidate key rotation', 'candidate removal'].includes(label)
      ? open({ enrollmentCandidates: [candidate] }) : registry
    const saved = write(previous, read(previous), blocked)
    const binding = audit().at(-1).binding
    const replacement = open(overrides)
    assert.throws(() => read(previous), stale)
    assert.throws(() => write(previous, saved, ready), stale)
    const current = read(replacement)
    expectState(replacement, admin, current, empty, overrides.plannedAssets?.[0] ?? planned)
    assert.notEqual(current.revision, saved.revision)
    const [, , invalidated, readAgain] = audit()
    assertInvalidated(invalidated)
    assert.equal(invalidated.binding, binding)
    assert.notEqual(readAgain.binding, binding)
    assert.doesNotMatch(JSON.stringify(audit()), /a{64}|b{64}|admin-subject/)
  })
}

for (const [label, members] of [
  ['removed', [other, viewer]],
  ['demoted', [{ ...admin, role: 'viewer', sites: ['s1'] }, other, viewer]],
  ['replaced under the same ID', [{ ...admin, subject: 'replacement-subject' }, other, viewer]],
]) {
  test(`administrator ${label} loses access through prior handles and owned state is invalidated`, t => {
    const { registry, open, audit } = fixture(t)
    const saved = write(registry, read(registry), blocked)
    const binding = audit().at(-1).binding
    const changed = open({ members })
    const current = read(changed, other)
    expectState(changed, other, current, empty)
    assert.notEqual(current.revision, saved.revision)
    const denied = error => error.status === 403
    assert.throws(() => read(registry), denied)
    assert.throws(() => write(registry, current, ready), denied)
    assert.throws(() => write(changed, saved, ready, other), stale)
    const [, , invalidated] = audit()
    assertInvalidated(invalidated)
    assert.equal(invalidated.binding, binding)
    assert.equal(audit().length, 4)
    if (label === 'replaced under the same ID') {
      const replacement = members[0]
      write(changed, current, ready, replacement)
      assert.equal(audit().at(-1).actor, actorHash(replacement))
      assert.notEqual(audit().at(-1).actor, actorHash(admin))
    }
  })
}

test('required audit insert rolls back read, save, clear and startup invalidation', t => {
  const { registry, open, sql, audit, state } = fixture(t)
  const saved = write(registry, read(registry), blocked)
  const before = [state(), audit()]
  sql.exec(`
    CREATE TRIGGER suppress_exception_audit BEFORE INSERT ON enrollment_exception_audit
    BEGIN SELECT RAISE(IGNORE); END;
  `)
  const unavailable = { status: 503, code: 'unavailable' }
  assert.throws(() => read(registry), unavailable)
  assert.throws(() => write(registry, saved, ready, other), unavailable)
  assert.throws(() => write(registry, saved, cleared), unavailable)
  assert.throws(() => open({ plannedAssets: [], members: [other, viewer] }), unavailable)
  assert.deepEqual([state(), audit()], before)
  sql.exec('DROP TRIGGER suppress_exception_audit')
  assert.deepEqual(read(registry), saved)
  assert.equal(write(registry, saved, ready, other).ownerId, other.id)
})

test('missing state update rolls back its audit and corrupt current state fails closed', t => {
  const { registry, sql, state, audit } = fixture(t)
  const saved = write(registry, read(registry), blocked)
  const before = [state(), audit()]
  const unavailable = { status: 503, code: 'unavailable' }
  sql.exec(`
    CREATE TRIGGER suppress_exception_update BEFORE UPDATE ON enrollment_exception
    BEGIN SELECT RAISE(IGNORE); END;
  `)
  assert.throws(() => write(registry, saved, ready), unavailable)
  assert.deepEqual([state(), audit()], before)
  sql.exec(`
    DROP TRIGGER suppress_exception_update;
    PRAGMA ignore_check_constraints = ON;
    UPDATE enrollment_exception SET reason = 'invalid' WHERE id = 'planned';
  `)
  assert.throws(() => read(registry), unavailable)
  assert.throws(() => write(registry, saved, ready), unavailable)
  assert.deepEqual(audit(), before[1])
})

for (const [operation, values, member] of [
  ['save', blocked, admin],
  ['takeover', ready, other],
  ['clear', cleared, other],
]) {
  for (const [fault, trigger] of [
    ['owner rewrite', `AFTER UPDATE ON enrollment_exception
      BEGIN UPDATE enrollment_exception SET owner_id = 'viewer' WHERE id = NEW.id; END`],
    ['state rewrite', `AFTER UPDATE ON enrollment_exception
      BEGIN
        UPDATE enrollment_exception SET retry = CASE WHEN NEW.retry = 'ready' THEN 'blocked' ELSE 'ready' END
        WHERE id = NEW.id;
      END`],
    ['audit deletion', `AFTER INSERT ON enrollment_exception_audit
      BEGIN DELETE FROM enrollment_exception_audit WHERE ordinal = NEW.ordinal; END`],
    ['audit rewrite', `AFTER INSERT ON enrollment_exception_audit
      BEGIN UPDATE enrollment_exception_audit SET actor = 'system' WHERE ordinal = NEW.ordinal; END`],
  ]) {
    test(`${operation} rolls back ${fault} and accepts the original revision on retry`, t => {
      const { registry, sql, state, audit } = fixture(t)
      const initial = read(registry)
      const current = operation === 'save' ? initial : write(registry, initial, blocked)
      const before = [state(), audit()]
      sql.exec(`CREATE TRIGGER corrupt_exception ${trigger};`)
      assert.throws(() => write(registry, current, values, member), { status: 503, code: 'unavailable' })
      assert.deepEqual([state(), audit()], before)

      sql.exec('DROP TRIGGER corrupt_exception')
      const result = write(registry, current, values, member)
      assert.notEqual(result.revision, current.revision)
      expectState(registry, member, result, operation === 'clear' ? empty : {
        ...values, ownerId: member.id, changedAt: state().find(row => row.id === planned.id).changed_at,
      })
      assert.equal(audit().length, before[1].length + 1)
      const entry = audit().at(-1)
      assert.equal(entry.action, operation === 'clear' ? 'clear' : 'save')
      assert.equal(entry.actor, actorHash(member))
      assert.deepEqual(read(registry, member), result)
    })
  }
}
