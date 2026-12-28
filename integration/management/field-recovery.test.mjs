import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { createRegistry } from './registry.mjs'
import { actorHash } from './registry/receipts.mjs'

const admin = { id: 'admin', label: 'Admin', issuer: 'synthetic', subject: 'first', role: 'admin', sites: [] }
const other = { ...admin, id: 'other', subject: 'second' }
const viewer = { ...admin, id: 'viewer', subject: 'viewer', role: 'viewer', sites: ['north'] }
const pc = { id: 'pc1', name: 'Test PC', site: 'north', generation: 1, fingerprint: 'a'.repeat(64) }
const time = '2026-01-01T00:00:00.123Z'
const forbidden = { status: 403, code: 'forbidden' }
const missing = { status: 404, code: 'not-found' }
const stale = { status: 409, code: 'stale-field-recovery' }
const invalid = { status: 400, code: 'invalid-field-recovery' }
const unavailable = { status: 503, code: 'unavailable' }
const hash = /^[a-f0-9]{64}$/

function fixture(t) {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse(time) })
  const dir = mkdtempSync(join(tmpdir(), 'rete-field-recovery-'))
  const db = join(dir, 'registry.sqlite')
  const handles = new Set()
  let sql
  t.after(() => {
    sql?.close()
    for (const handle of handles) handle.close()
    rmSync(dir, { recursive: true, force: true })
  })
  function open({ devices = [pc], members = [admin, other, viewer] } = {}) {
    const registry = createRegistry({
      db, devices, members,
      organization: { id: 'org', label: 'Test organization' },
      sites: [{ id: 'north', label: 'North' }, { id: 'south', label: 'South' }],
    })
    handles.add(registry)
    return registry
  }
  const registry = open()
  sql = new DatabaseSync(db)
  return {
    registry, open, sql,
    close(handle) {
      handle.close()
      handles.delete(handle)
    },
    audit: () => sql.prepare('SELECT * FROM field_recovery_audit ORDER BY rowid').all(),
    events: () => sql.prepare('SELECT * FROM field_recovery_event').all(),
  }
}

const read = (registry, member = admin, id = pc.id) => registry.fieldRecovery(member, id)
const detail = registry => registry.detail(admin, pc.id).device
const control = registry => detail(registry).reportControl
const toggle = (registry, action) => registry.controlReport(admin, pc.id, {
  action, revision: control(registry).revision,
})
const command = ({ revision, controlRevision }, action) => ({ revision, controlRevision, action })
const write = (registry, current, action, member = admin) =>
  registry.fieldRecovery(member, pc.id, command(current, action))
const event = (action, actorId, recordedAt = time) => ({ action, actorId, recordedAt })

function expectRecovery(registry, result, state, events, member = admin, generation = pc.generation) {
  const { revision } = result
  assert.match(revision, hash)
  assert.notEqual(revision, control(registry).revision)
  assert.deepEqual(result, {
    id: pc.id, generation, scopeRevision: registry.me(member).scopeRevision,
    revision, controlRevision: control(registry).revision, state, events,
  })
}

test('only current administrators can read or write a stopped device and invalid requests leave no audit', t => {
  const { registry, audit, events } = fixture(t)
  assert.equal(registry.me(admin).fieldRecoverySupported, true)
  assert.equal(Object.hasOwn(registry.me(viewer), 'fieldRecoverySupported'), false)
  assert.throws(() => read(registry), stale)
  toggle(registry, 'suspend')
  const current = read(registry)
  expectRecovery(registry, current, 'none', [])
  const body = command(current, 'request')
  const forgedViewer = { ...viewer, role: 'admin' }
  assert.throws(() => read(registry, null), { status: 401, code: 'unauthenticated' })
  assert.throws(() => read(registry, { ...admin, subject: 'unknown' }), { status: 403, code: 'no-membership' })
  assert.throws(() => read(registry, forgedViewer), forbidden)
  assert.throws(() => write(registry, current, 'request', forgedViewer), forbidden)
  assert.throws(() => read(registry, admin, 'missing'), missing)
  assert.throws(() => registry.fieldRecovery(admin, 'missing', body), missing)
  for (const malformed of [null, [], { action: 'request', revision: body.revision },
    { ...body, actorId: other.id }, { ...body, revision: 'A'.repeat(64) },
    { ...body, controlRevision: 'bad' }, { ...body, action: 'resume' }]) {
    assert.throws(() => registry.fieldRecovery(admin, pc.id, malformed), invalid)
  }
  assert.deepEqual(events(), [])
  assert.deepEqual(audit().map(row => row.action), ['read'])
})

test('competing SQLite connections allow one transition per revision and leave reporting frozen', t => {
  const { registry, open, audit, events } = fixture(t)
  const report = sequence => registry.report(pc.fingerprint, {
    id: pc.id, generation: pc.generation, sequence, os: 'windows', version: '1.2.3',
  })
  assert.deepEqual(report(1), { accepted: true })
  toggle(registry, 'suspend')
  const peer = open()
  const frozen = detail(registry)
  const first = read(registry)
  const competing = read(peer, other)
  assert.throws(() => write(registry, first, 'confirm'), stale)
  assert.throws(() => write(registry, { ...first, controlRevision: '0'.repeat(64) }, 'request'), stale)

  const pending = write(registry, first, 'request')
  expectRecovery(registry, pending, 'pending', [event('request', admin.id)])
  assert.notEqual(pending.revision, first.revision)
  assert.throws(() => write(peer, competing, 'request', other), stale)
  assert.throws(() => write(registry, pending, 'request'), stale)

  const pendingPeer = read(peer, other)
  const earlier = '2026-01-01T00:00:00.122Z'
  t.mock.timers.setTime(Date.parse(earlier))
  const history = [event('request', admin.id), event('confirm', other.id, earlier)]
  const confirmed = write(peer, pendingPeer, 'confirm', other)
  expectRecovery(peer, confirmed, 'confirmed', history, other)
  assert.notEqual(confirmed.revision, pendingPeer.revision)
  assert.throws(() => write(registry, pending, 'confirm'), stale)
  assert.throws(() => write(peer, confirmed, 'confirm', other), stale)
  assert.throws(() => write(peer, confirmed, 'request', other), stale)
  expectRecovery(registry, read(registry), 'confirmed', history)
  const rows = audit()
  const saved = events()
  assert.deepEqual(rows.map(row => row.action), ['read', 'read', 'request', 'read', 'confirm', 'read'])
  assert.equal(saved.length, 2)
  const binding = saved[0].binding
  const round = saved[0].report_control_revision
  assert.ok(binding)
  assert.ok(round > 0)
  for (const row of [...rows, ...saved]) {
    assert.equal(row.binding, binding)
    assert.equal(row.report_control_revision, round)
    assert.equal(row.id, pc.id)
    assert.equal(row.generation, pc.generation)
  }
  for (const row of [...rows, ...saved].filter(row => row.action !== 'read')) {
    const confirming = row.action === 'confirm'
    assert.equal(row.actor_hash, actorHash(confirming ? other : admin))
    assert.equal(row.recorded_at, confirming ? earlier : time)
  }
  assert.throws(() => report(2), forbidden)
  t.mock.timers.setTime(Date.parse(time))
  assert.deepEqual(detail(registry), frozen)
})

test('restart preserves history and a new suspension starts an empty recovery', t => {
  const f = fixture(t)
  toggle(f.registry, 'suspend')
  const pending = write(f.registry, read(f.registry), 'request')
  f.close(f.registry)
  const restarted = f.open()
  const restored = read(restarted)
  expectRecovery(restarted, restored, 'pending', [event('request', admin.id)])
  assert.throws(() => write(restarted, pending, 'confirm'), stale)
  const confirmed = write(restarted, restored, 'confirm')
  f.close(restarted)
  const current = f.open()
  expectRecovery(current, read(current), 'confirmed', [
    event('request', admin.id), event('confirm', admin.id),
  ])
  toggle(current, 'resume')
  assert.throws(() => read(current), stale)
  assert.throws(() => write(current, confirmed, 'request'), stale)
  toggle(current, 'suspend')
  expectRecovery(current, read(current), 'none', [])
  assert.throws(() => write(current, confirmed, 'request'), stale)
  assert.equal(f.events().length, 2)
})

for (const [label, device] of [
  ['site movement', { ...pc, site: 'south' }],
  ['device replacement', { ...pc, generation: 2, fingerprint: 'b'.repeat(64) }],
  ['re-enrollment', { ...pc, generation: 2, fingerprint: 'c'.repeat(64) }],
]) {
  test(`${label} isolates recovery from the previous installation binding`, t => {
    const { registry, open, audit, events } = fixture(t)
    toggle(registry, 'suspend')
    const pending = write(registry, read(registry), 'request')
    if (label === 're-enrollment') assert.throws(() => read(open({ devices: [] })), missing)
    const current = open({ devices: [device] })
    const before = audit()
    assert.throws(() => read(registry), missing)
    assert.throws(() => write(registry, pending, 'confirm'), missing)
    assert.deepEqual(audit(), before)
    if (device.generation !== pc.generation) {
      assert.throws(() => read(current), stale)
      toggle(current, 'suspend')
    }
    expectRecovery(current, read(current), 'none', [], admin, device.generation)
    assert.throws(() => write(current, pending, 'confirm'), stale)
    assert.equal(events().length, 1)
  })
}

test('same-ID administrator replacement redacts prior actor and blocks the stale principal', t => {
  const { registry, open, audit } = fixture(t)
  toggle(registry, 'suspend')
  const pending = write(registry, read(registry), 'request')
  const replacement = { ...admin, subject: 'replacement' }
  const current = open({ members: [replacement, other, viewer] })
  const before = audit()
  assert.throws(() => read(registry), forbidden)
  assert.throws(() => write(registry, pending, 'confirm'), forbidden)
  assert.deepEqual(audit(), before)
  const restored = read(current, replacement)
  assert.deepEqual(restored.events, [event('request', null)])
  const confirmed = write(current, restored, 'confirm', replacement)
  assert.deepEqual(confirmed.events, [event('request', null), event('confirm', replacement.id)])
  assert.equal(audit().find(row => row.action === 'request').actor_hash, actorHash(admin))
  assert.equal(audit().find(row => row.action === 'confirm').actor_hash, actorHash(replacement))
})

for (const [table, action] of [
  ['field_recovery_audit', 'read'],
  ['field_recovery_audit', 'request'],
  ['field_recovery_audit', 'confirm'],
  ['field_recovery_event', 'request'],
  ['field_recovery_event', 'confirm'],
]) {
  test(`${action} rolls back when SQLite suppresses insertion into ${table}`, t => {
    const { registry, sql, audit, events } = fixture(t)
    toggle(registry, 'suspend')
    let current = read(registry)
    if (action === 'confirm') current = write(registry, current, 'request')
    const before = [audit(), events(), detail(registry)]
    const perform = () => action === 'read' ? read(registry) : write(registry, current, action)
    sql.exec(`
      CREATE TRIGGER suppress_insert BEFORE INSERT ON ${table}
      BEGIN SELECT RAISE(IGNORE); END;
    `)
    assert.throws(perform, unavailable)
    assert.deepEqual([audit(), events(), detail(registry)], before)
    sql.exec('DROP TRIGGER suppress_insert')
    assert.equal(perform().state, { read: 'none', request: 'pending', confirm: 'confirmed' }[action])
    assert.equal(audit().length, before[0].length + 1)
  })
}

for (const corruption of [
  "DELETE FROM field_recovery_event WHERE action = 'request'",
  "DELETE FROM field_recovery_event WHERE action = 'confirm'",
  "DELETE FROM field_recovery_audit WHERE action = 'confirm'",
  "UPDATE field_recovery_audit SET action = 'request' WHERE action = 'confirm'",
  "UPDATE field_recovery_audit SET id = 'pc2' WHERE action = 'confirm'",
  "UPDATE field_recovery_audit SET generation = 2 WHERE action = 'confirm'",
  "UPDATE field_recovery_audit SET recorded_at = '2026-01-01T00:00:00.124Z' WHERE action = 'confirm'",
  "INSERT INTO field_recovery_audit SELECT * FROM field_recovery_audit WHERE action = 'request'",
  `UPDATE field_recovery_event SET actor_hash = '${actorHash(admin)}' WHERE action = 'confirm'`,
]) {
  test(`recovery rejects inconsistent history after ${corruption}`, t => {
    const { registry, sql, audit, events } = fixture(t)
    toggle(registry, 'suspend')
    const pending = write(registry, read(registry), 'request')
    write(registry, pending, 'confirm', other)
    assert.equal(sql.prepare(corruption).run().changes, 1)
    const before = [audit(), events()]
    assert.throws(() => read(registry), unavailable)
    assert.throws(() => write(registry, pending, 'confirm'), unavailable)
    assert.deepEqual([audit(), events()], before)
  })
}

for (const [action, mutation] of [
  ['read', 'DELETE FROM field_recovery_audit WHERE rowid = NEW.rowid'],
  ['read', "UPDATE field_recovery_audit SET id = 'pc2' WHERE rowid = NEW.rowid"],
  ['read', 'UPDATE field_recovery_audit SET report_control_revision = NEW.report_control_revision + 1 WHERE rowid = NEW.rowid'],
  ['read', `INSERT INTO field_recovery_audit
    SELECT NEW.action, NEW.actor_hash, 'pc2', NEW.generation, NEW.binding,
      NEW.report_control_revision, NEW.recorded_at`],
  ['request', "UPDATE field_recovery_audit SET binding = 'other' WHERE rowid = NEW.rowid"],
  ['confirm', `INSERT INTO field_recovery_audit
    SELECT 'read', NEW.actor_hash, NEW.id, NEW.generation, NEW.binding,
      NEW.report_control_revision, NEW.recorded_at`],
]) {
  test(`${action} rolls back after audit trigger runs ${mutation}`, t => {
    const { registry, sql, audit, events } = fixture(t)
    toggle(registry, 'suspend')
    let current = read(registry)
    if (action === 'confirm') current = write(registry, current, 'request')
    const before = [audit(), events()]
    sql.exec(`
      CREATE TRIGGER mutate_audit AFTER INSERT ON field_recovery_audit
      WHEN NEW.action = '${action}' AND NEW.id = '${pc.id}'
      BEGIN ${mutation}; END;
    `)
    const perform = () => action === 'read' ? read(registry) : write(registry, current, action)
    assert.throws(perform, unavailable)
    assert.deepEqual([audit(), events()], before)
    sql.exec('DROP TRIGGER mutate_audit')
    perform()
    assert.equal(audit().length, before[0].length + 1)
  })
}

test('read audit rolls back when its trigger changes the confirming actor', t => {
  const { registry, sql, audit, events } = fixture(t)
  toggle(registry, 'suspend')
  const pending = write(registry, read(registry), 'request')
  write(registry, pending, 'confirm', other)
  sql.exec(`
    CREATE TRIGGER replace_actor AFTER INSERT ON field_recovery_audit
    WHEN NEW.action = 'read'
    BEGIN UPDATE field_recovery_event SET actor_hash = NEW.actor_hash WHERE action = 'confirm'; END;
  `)
  const before = [audit(), events()]
  assert.throws(() => read(registry), unavailable)
  assert.deepEqual([audit(), events()], before)
})

test('confirmation rolls back when an audit trigger removes its event', t => {
  const { registry, sql, audit, events } = fixture(t)
  toggle(registry, 'suspend')
  const pending = write(registry, read(registry), 'request')
  sql.exec(`
    CREATE TRIGGER remove_confirmation AFTER INSERT ON field_recovery_audit
    WHEN NEW.action = 'confirm'
    BEGIN DELETE FROM field_recovery_event WHERE action = 'confirm'; END;
  `)
  const before = [audit(), events(), detail(registry)]
  assert.throws(() => write(registry, pending, 'confirm'), unavailable)
  assert.deepEqual([audit(), events(), detail(registry)], before)
})
