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
const members = [admin, other, viewer]
const time = '2026-01-01T00:00:00.123Z'
const later = '2026-01-01T00:00:00.456Z'
const expired = { status: 400, code: 'cursor-expired' }
const unavailable = { status: 503, code: 'unavailable' }

const device = (id, site = 'north', generation = 1) => ({
  id, name: `Synthetic ${id}`, site, generation,
  fingerprint: Buffer.from(`${id}:${generation}`).toString('hex').padEnd(64, '0'),
})
const fleet = Array.from({ length: 21 }, (_, i) => device(`pc_${String(i).padStart(2, '0')}`))
const [first, second] = fleet

function fixture(t, devices = fleet) {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse(time) })
  const directory = mkdtempSync(join(tmpdir(), 'rete-field-queue-'))
  const db = join(directory, 'registry.sqlite')
  const handles = []
  let sql
  t.after(() => {
    sql?.close()
    for (const handle of handles) handle.close()
    rmSync(directory, { recursive: true, force: true })
  })
  function open(overrides = {}) {
    const registry = createRegistry({
      db, devices, members,
      organization: { id: 'org', label: 'Synthetic organization' },
      sites: [{ id: 'north', label: 'North' }, { id: 'south', label: 'South' }],
      ...overrides,
    })
    handles.push(registry)
    return registry
  }
  const registry = open()
  sql = new DatabaseSync(db)
  return {
    registry, open, sql,
    audit: () => sql.prepare('SELECT * FROM field_recovery_queue_audit ORDER BY rowid').all(),
    recoveryAudit: () => sql.prepare('SELECT * FROM field_recovery_audit ORDER BY rowid').all(),
  }
}

const read = (registry, query = {}, member = admin) =>
  registry.fieldRecoveryQueue(member, new URLSearchParams(query))

function control(registry, id, action) {
  const { revision } = registry.detail(admin, id).device.reportControl
  registry.controlReport(admin, id, { action, revision })
}

function recover(registry, id, action) {
  const { revision, controlRevision } = registry.fieldRecovery(admin, id)
  registry.fieldRecovery(admin, id, { action, revision, controlRevision })
}

function row({ id, name, site, generation }, state = 'none', changedAt = null) {
  return { id, name, siteId: site, generation, state, changedAt }
}

test('pages current suspensions in ID order and counts q/site matches before applying state', t => {
  const south = device('pc_south', 'south')
  const running = device('pc_running')
  const { registry, audit, recoveryAudit } = fixture(t, [running, south, ...fleet.toReversed()])
  for (const { id } of [south, ...fleet]) control(registry, id, 'suspend')
  recover(registry, first.id, 'request')
  recover(registry, second.id, 'request')
  t.mock.timers.setTime(Date.parse(later))
  recover(registry, second.id, 'confirm')
  const priorRecoveryAudit = recoveryAudit()
  const filters = { q: 'PC_', site: 'north' }
  const counts = { none: 19, pending: 1, confirmed: 1 }
  const items = [row(first, 'pending', time), row(second, 'confirmed', later), ...fleet.slice(2).map(item => row(item))]
  const scopeRevision = registry.me(admin).scopeRevision

  const page = read(registry, filters)
  assert.equal(typeof page.nextCursor, 'string')
  assert.ok(page.nextCursor.length > 0 && page.nextCursor.length <= 512)
  assert.deepEqual(page, { scopeRevision, total: 21, counts, items: items.slice(0, 20), nextCursor: page.nextCursor })
  assert.deepEqual(read(registry, { ...filters, cursor: page.nextCursor }), {
    scopeRevision, total: 21, counts, items: items.slice(20), nextCursor: null,
  })
  for (const state of ['none', 'pending', 'confirmed']) {
    assert.deepEqual(read(registry, { ...filters, state }), {
      scopeRevision, total: counts[state], counts,
      items: items.filter(item => item.state === state), nextCursor: null,
    })
  }
  assert.deepEqual(read(registry, { q: 'PC_', site: 'south', state: 'all' }).items, [row(south)])
  for (const query of [{ site: 'unregistered' }, { q: 'synthetic' }, { q: 'pc_running' }]) {
    assert.deepEqual(read(registry, query), {
      scopeRevision, total: 0, counts: { none: 0, pending: 0, confirmed: 0 }, items: [], nextCursor: null,
    })
  }
  assert.deepEqual(recoveryAudit(), priorRecoveryAudit)
  assert.deepEqual(audit().map(entry => ({ ...entry })),
    [[21, 20], [21, 1], [19, 19], [1, 1], [1, 1], [1, 1], [0, 0], [0, 0], [0, 0]]
      .map(([matched_count, returned_count]) => ({
        actor_hash: actorHash(admin), recorded_at: later, matched_count, returned_count,
      })))
})

test('checks current administrator authority and strict query values without auditing failures', t => {
  const { registry, open, audit } = fixture(t, [first])
  assert.equal(registry.me(admin).fieldRecoveryQueueSupported, true)
  assert.equal(Object.hasOwn(registry.me(viewer), 'fieldRecoveryQueueSupported'), false)
  assert.throws(() => read(registry, {}, null), { status: 401, code: 'unauthenticated' })
  assert.throws(() => read(registry, {}, { ...viewer, role: 'admin' }), { status: 403, code: 'forbidden' })
  assert.throws(() => read(registry, {}, { ...admin, subject: 'missing' }), { status: 403, code: 'no-membership' })
  for (const query of [
    'q=', 'site=', 'state=', 'cursor=', 'q=a&%71=b', 'site=north&site=south',
    'state=all&state=none', 'cursor=a&cursor=b', 'state=Pending', 'state=unknown',
    'extra=yes', 'q=%C3%A9', 'q=x%0A', `q=${'x'.repeat(65)}`,
  ]) {
    assert.throws(() => read(registry, query), { status: 400, code: 'invalid-query' }, query)
  }
  assert.throws(() => read(registry, { cursor: 'invalid' }), expired)
  const replacement = { ...admin, subject: 'replacement' }
  const current = open({ members: [replacement, other, viewer] })
  assert.throws(() => read(registry), { status: 403, code: 'forbidden' })
  assert.deepEqual(audit(), [])
  assert.equal(read(current, {}, replacement).total, 0)
  assert.equal(audit()[0].actor_hash, actorHash(replacement))
})

test('binds cursors to principal, filters and expiry and rejects changes outside the selected state', t => {
  const extra = device('pc_99')
  const { registry, open, audit } = fixture(t, [...fleet, extra])
  for (const { id } of [...fleet, extra]) control(registry, id, 'suspend')
  recover(registry, extra.id, 'request')
  const filters = { q: 'pc_', site: 'north', state: 'none' }
  const { nextCursor: cursor } = read(registry, filters)
  const next = { ...filters, cursor }
  assert.equal(typeof cursor, 'string')
  assert.ok(cursor.length > 0)
  const altered = (cursor[0] === 'A' ? 'B' : 'A') + cursor.slice(1)
  for (const query of [
    { ...next, cursor: altered }, { ...next, q: 'pc' }, { ...next, site: 'south' },
    { ...next, state: 'all' },
  ]) assert.throws(() => read(registry, query), expired)
  assert.throws(() => read(registry, next, other), expired)
  assert.equal(audit().length, 1)

  t.mock.timers.setTime(Date.parse(time) + 299_999)
  assert.deepEqual(read(registry, next).items, [row(fleet[20])])
  t.mock.timers.setTime(Date.parse(time) + 300_000)
  assert.throws(() => read(registry, next), expired)

  const fresh = read(registry, filters)
  recover(open(), extra.id, 'confirm')
  assert.throws(() => read(registry, { ...filters, cursor: fresh.nextCursor }), expired)
  const updated = read(registry, filters)
  assert.deepEqual(updated.items, fresh.items)
  assert.equal(updated.total, fresh.total)
  assert.deepEqual(updated.counts, { none: 21, pending: 0, confirmed: 1 })
})

test('resumption removes a device, a new round resets recovery, and a replaced binding disappears from old handles', t => {
  const { registry, open, recoveryAudit } = fixture(t)
  for (const { id } of fleet) control(registry, id, 'suspend')
  recover(registry, first.id, 'request')
  recover(registry, first.id, 'confirm')
  const initial = read(registry)
  const peer = open()
  control(peer, first.id, 'resume')
  assert.equal(read(registry, { q: first.id }).total, 0)
  assert.throws(() => read(registry, { cursor: initial.nextCursor }), expired)
  control(peer, first.id, 'suspend')
  const newRound = read(registry)
  assert.deepEqual(newRound.items[0], row(first))
  control(peer, first.id, 'resume')
  control(peer, first.id, 'suspend')
  assert.throws(() => read(registry, { cursor: newRound.nextCursor }), expired)
  const beforeReplacement = read(registry)
  assert.deepEqual(beforeReplacement.items, newRound.items)

  const replacement = device(first.id, 'south', 2)
  const current = open({ devices: [replacement, ...fleet.slice(1)] })
  assert.equal(read(registry, { q: first.id }).total, 0)
  assert.equal(read(current, { q: first.id }).total, 0)
  assert.throws(() => read(registry, { cursor: beforeReplacement.nextCursor }), expired)
  control(current, replacement.id, 'suspend')
  assert.deepEqual(read(current, { q: replacement.id }).items, [row(replacement)])
  assert.equal(read(registry, { q: first.id }).total, 0)
  assert.equal(recoveryAudit().filter(entry => entry.action === 'confirm').length, 1)
})

test('fails closed if current recovery event and audit disagree', t => {
  const { registry, sql, audit } = fixture(t, [first])
  control(registry, first.id, 'suspend')
  recover(registry, first.id, 'request')
  assert.equal(sql.prepare("DELETE FROM field_recovery_audit WHERE action = 'request'").run().changes, 1)
  assert.throws(() => read(registry), unavailable)
  assert.deepEqual(audit(), [])
})

for (const [name, timing, mutation] of [
  ['suppressed', 'BEFORE', 'SELECT RAISE(IGNORE)'],
  ['removed', 'AFTER', 'DELETE FROM field_recovery_queue_audit WHERE rowid = NEW.rowid'],
  ['modified', 'AFTER', 'UPDATE field_recovery_queue_audit SET matched_count = NEW.matched_count + 1 WHERE rowid = NEW.rowid'],
  ['duplicated', 'AFTER', `INSERT INTO field_recovery_queue_audit
    (actor_hash, recorded_at, matched_count, returned_count)
    VALUES (NEW.actor_hash, NEW.recorded_at, NEW.matched_count, NEW.returned_count)`],
]) {
  test(`rolls back a queue read when its aggregate audit is ${name}`, t => {
    const { registry, sql, audit, recoveryAudit } = fixture(t, [first])
    control(registry, first.id, 'suspend')
    recover(registry, first.id, 'request')
    read(registry)
    const before = audit()
    const priorRecoveryAudit = recoveryAudit()
    sql.exec(`CREATE TRIGGER mutate_queue_audit ${timing} INSERT ON field_recovery_queue_audit
      BEGIN ${mutation}; END;`)
    assert.throws(() => read(registry), unavailable)
    assert.deepEqual(audit(), before)
    assert.deepEqual(recoveryAudit(), priorRecoveryAudit)
    sql.exec('DROP TRIGGER mutate_queue_audit')
    assert.deepEqual(read(registry).items, [row(first, 'pending', time)])
    assert.equal(audit().length, before.length + 1)
  })
}
