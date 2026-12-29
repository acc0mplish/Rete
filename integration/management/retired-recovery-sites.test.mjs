import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { createRegistry } from './registry.mjs'
import { actorHash } from './registry/receipts.mjs'

const admin = { id: 'admin', label: 'Admin', issuer: 'synthetic', subject: 'a', role: 'admin', sites: [] }
const viewer = { ...admin, id: 'viewer', subject: 'v', role: 'viewer', sites: ['north'] }
const sites = [{ id: 'south', label: 'South' }, { id: 'north', label: 'North' }]
const time = '2026-01-02T00:00:00.123Z'
const recovery = { recovery: '1' }
const aggregate = { ...recovery, recoverySites: '1' }
const pending = { recoveryState: 'pending' }
const expired = { status: 400, code: 'cursor-expired' }
const unavailable = { status: 503, code: 'unavailable' }

function device(index, site = 'north', generation = 2) {
  return {
    id: `pc${index}`, name: 'Test PC', site, generation,
    fingerprint: (index * 100 + generation).toString(16).padStart(64, '0'),
  }
}

function fixture(t) {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse(time) })
  const directory = mkdtempSync(join(tmpdir(), 'rete-retired-recovery-sites-'))
  const db = join(directory, 'registry.sqlite')
  t.after(() => rmSync(directory, { recursive: true, force: true }))

  function run(devices, inspect = () => {}) {
    const registry = createRegistry({
      db, devices, sites, members: [admin, viewer],
      organization: { id: 'org', label: 'Test organization' },
    })
    try {
      return inspect(registry)
    } finally {
      registry.close()
    }
  }

  function sql(inspect) {
    const database = new DatabaseSync(db)
    try {
      return inspect(database)
    } finally {
      database.close()
    }
  }

  function assertAudit(counts) {
    const rows = sql(database => database.prepare(`
      SELECT actor_hash, recorded_at, returned_count FROM retired_recovery_audit ORDER BY rowid
    `).all().map(row => ({ ...row })))
    assert.deepEqual(rows, counts.map(count => ({
      actor_hash: actorHash(admin), recorded_at: time, returned_count: count,
    })))
  }

  return { run, sql, assertAudit }
}

function read(registry, query = {}, member = admin) {
  return registry.retired(member, new URLSearchParams(query))
}

function recordRecovery(registry, id, state) {
  const { revision } = registry.detail(admin, id).device.reportControl
  registry.controlReport(admin, id, { action: 'suspend', revision })
  let current = registry.fieldRecovery(admin, id)
  for (const action of state === 'confirmed' ? ['request', 'confirm'] : ['request']) {
    current = registry.fieldRecovery(admin, id, {
      action, revision: current.revision, controlRevision: current.controlRevision,
    })
  }
  assert.equal(current.state, state)
}

test('aggregates all candidates before the recovery state filter and pagination', t => {
  const { run, assertAudit } = fixture(t)
  const pendingDevices = Array.from({ length: 21 }, (_, index) => device(index))
  const fleet = [...pendingDevices, device(21), device(22, 'south'), device(23, 'south', 1)]
  run(fleet, registry => {
    for (const { id } of pendingDevices) recordRecovery(registry, id, 'pending')
    for (const id of ['pc21', 'pc23']) recordRecovery(registry, id, 'confirmed')
  })

  run([], registry => {
    const expected = [
      { siteId: 'north', pending: 21, confirmed: 1, unknown: 0 },
      { siteId: 'south', pending: 0, confirmed: 1, unknown: 1 },
    ]
    const first = read(registry, aggregate)
    assert.deepEqual(first.recoverySites, expected)
    assert.equal(first.total, 24)
    assert.ok(first.nextCursor)
    const second = read(registry, { ...aggregate, cursor: first.nextCursor })
    assert.deepEqual(second.recoverySites, expected)
    assert.equal(second.total, 24)
    assert.equal(second.nextCursor, null)
    assert.equal(first.items.length, 20)
    assert.equal(second.items.length, 4)
    const pendingItems = [...pendingDevices].reverse().map(({ id }) => [id, 'pending'])
    assert.deepEqual([...first.items, ...second.items].map(row => [row.id, row.recoveryAtRetirement]),
      [['pc23', 'confirmed'], ['pc22', 'unknown'], ['pc21', 'confirmed'], ...pendingItems])

    const pendingQuery = { ...aggregate, ...pending }
    const filtered = read(registry, pendingQuery)
    assert.deepEqual(filtered.recoverySites, expected)
    assert.equal(filtered.total, 21)
    assert.equal(filtered.recoveryState, 'pending')
    assert.ok(filtered.nextCursor)
    const last = read(registry, { ...pendingQuery, cursor: filtered.nextCursor })
    assert.deepEqual(last.recoverySites, expected)
    assert.equal(last.total, 21)
    assert.equal(last.nextCursor, null)
    assert.equal(filtered.items.length, 20)
    assert.equal(last.items.length, 1)
    assert.deepEqual([...filtered.items, ...last.items].map(row => [row.id, row.recoveryAtRetirement]),
      pendingItems)

    const narrowed = read(registry, {
      ...pendingQuery, site: 'south', generation: '2', q: 'PC22',
      retiredFrom: '2026-01-02', retiredTo: '2026-01-02',
    })
    assert.deepEqual(narrowed.recoverySites, [{ siteId: 'south', pending: 0, confirmed: 0, unknown: 1 }])
    assert.equal(narrowed.total, 0)
    assert.deepEqual(narrowed.items, [])
    assert.equal(narrowed.nextCursor, null)

    const generation = read(registry, { ...aggregate, generation: '2', recoveryState: 'confirmed' })
    assert.deepEqual(generation.recoverySites, [
      expected[0], { siteId: 'south', pending: 0, confirmed: 0, unknown: 1 },
    ])
    assert.equal(generation.total, 1)
    assert.deepEqual(generation.items.map(row => row.id), ['pc21'])

    const empty = read(registry, { ...aggregate, retiredTo: '2026-01-01' })
    assert.deepEqual(empty.recoverySites, [])
    assert.equal(empty.total, 0)
    assert.deepEqual(empty.items, [])
    assert.equal(empty.nextCursor, null)

    for (const query of [{}, recovery, { ...recovery, ...pending }]) {
      const oldMode = read(registry, query)
      assert.equal(Object.hasOwn(oldMode, 'recoverySites'), false)
      assert.ok(oldMode.nextCursor)
      assert.throws(() => read(registry, { ...query, cursor: first.nextCursor }), expired)
      assert.throws(() => read(registry, { ...query, ...aggregate, cursor: oldMode.nextCursor }), expired)
    }
    assert.throws(() => read(registry, { ...recovery, ...pending, cursor: filtered.nextCursor }), expired)
  })
  assertAudit([20, 4, 20, 1, 0, 1, 0, 20, 20])
})

test('rejects malformed aggregate options and unauthorized reads without auditing', t => {
  const { run, assertAudit } = fixture(t)
  run([device(0)])
  run([], registry => {
    for (const member of [viewer, { ...viewer, role: 'admin' }]) {
      assert.throws(() => read(registry, aggregate, member), { status: 403, code: 'forbidden' })
    }
    assert.throws(() => read(registry, aggregate, null), { status: 401, code: 'unauthenticated' })
    for (const query of [
      'recoverySites=1', 'recoverySites=1&recoveryState=pending', 'recovery=0&recoverySites=1',
      'recovery=1&recoverySites=', 'recovery=1&recoverySites=0', 'recovery=1&recoverySites=true',
      'recovery=1&recoverySites=1%20', 'recovery=1&recoverySites=1&recoverySites=1',
      'recovery=1&recoverySites=1&recoveryState=missing',
    ]) {
      assert.throws(() => read(registry, query), { status: 400, code: 'invalid-query' }, query)
    }
  })
  assertAudit([])
})

test('binding tracks individual candidate states even when aggregates and filtered items stay fixed', t => {
  const { run, sql, assertAudit } = fixture(t)
  const fleet = Array.from({ length: 23 }, (_, index) => device(index))
  run(fleet, registry => {
    for (const { id } of fleet.slice(0, 21)) recordRecovery(registry, id, 'pending')
    for (const id of ['pc21', 'pc22']) recordRecovery(registry, id, 'confirmed')
  })

  function setControl(id, suspended, revisionOffset) {
    sql(database => {
      const result = database.prepare(`
        UPDATE report_control SET suspended = ?, revision = revision + ? WHERE id = ?
      `).run(suspended, revisionOffset, id)
      assert.equal(result.changes, 1)
    })
  }

  run([], registry => {
    // A control round different from the retirement snapshot reads as unknown.
    setControl('pc21', 0, 1)
    const query = { ...aggregate, ...pending }
    const first = read(registry, query)
    assert.deepEqual(first.recoverySites, [{ siteId: 'north', pending: 21, confirmed: 1, unknown: 1 }])
    assert.ok(first.nextCursor)
    setControl('pc21', 1, -1)
    setControl('pc22', 0, 1)
    assert.throws(() => read(registry, { ...query, cursor: first.nextCursor }), expired)
    const refreshed = read(registry, query)
    assert.deepEqual(refreshed.recoverySites, first.recoverySites)
    assert.deepEqual(refreshed.items, first.items)
    assert.equal(refreshed.total, first.total)
  })
  assertAudit([20, 20])
})

test('bad evidence beyond page one rejects the whole aggregate without an audit row', t => {
  const { run, sql, assertAudit } = fixture(t)
  const fleet = [device(0, 'south'), ...Array.from({ length: 20 }, (_, index) => device(index + 1))]
  run(fleet, registry => recordRecovery(registry, 'pc0', 'pending'))
  run([])
  sql(database => {
    const result = database.prepare(
      "DELETE FROM field_recovery_audit WHERE id = 'pc0' AND action = 'request'",
    ).run()
    assert.equal(result.changes, 1)
  })

  run([], registry => {
    const legacy = read(registry, recovery)
    assert.equal(legacy.items.length, 20)
    assert.ok(legacy.nextCursor)
    assert.throws(() => read(registry, aggregate), unavailable)
    assert.throws(() => read(registry, { ...aggregate, recoveryState: 'unknown' }), unavailable)
    assertAudit([20])
    const narrowed = read(registry, { ...aggregate, site: 'north' })
    assert.deepEqual(narrowed.recoverySites, [{ siteId: 'north', pending: 0, confirmed: 0, unknown: 20 }])
    assert.equal(narrowed.total, 20)
    assert.equal(narrowed.items.length, 20)
    assert.equal(narrowed.nextCursor, null)
  })
  assertAudit([20, 20])
})
