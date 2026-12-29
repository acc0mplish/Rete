import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { createRegistry } from './registry.mjs'

const admin = { id: 'admin', label: 'Admin', issuer: 'synthetic', subject: 'a', role: 'admin', sites: [] }
const viewer = { ...admin, id: 'viewer', subject: 'v', role: 'viewer', sites: ['north'] }
const sites = [{ id: 'north', label: 'North' }, { id: 'south', label: 'South' }]
const time = Date.parse('2026-01-01T00:00:00.123Z')
const recovery = { recovery: '1' }
const pending = { ...recovery, recoveryState: 'pending' }
const expired = { status: 400, code: 'cursor-expired' }

function device(index, { id = `pc${index}`, site = 'north', generation = 2 } = {}) {
  return {
    id, name: 'Private display name', site, generation,
    fingerprint: (index * 100 + generation).toString(16).padStart(64, '0'),
  }
}

function fixture(t) {
  t.mock.timers.enable({ apis: ['Date'], now: time })
  const directory = mkdtempSync(join(tmpdir(), 'rete-retired-recovery-filter-'))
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

  const auditCounts = () => sql(database => database.prepare(`
    SELECT returned_count FROM retired_recovery_audit ORDER BY rowid
  `).all().map(row => row.returned_count))
  return { run, sql, auditCounts }
}

function read(registry, query, member = admin) {
  return registry.retired(member, new URLSearchParams(query))
}

function recordRecovery(registry, id, state = 'pending') {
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

function assertPage(page, state, total, ids) {
  assert.equal(page.recovery, true)
  assert.equal(page.recoveryState, state)
  assert.equal(page.total, total)
  assert.deepEqual(page.items.map(row => [row.id, row.recoveryAtRetirement]),
    ids.map(id => [id, state]))
  for (const row of page.items) {
    assert.deepEqual(Object.keys(row).sort(),
      ['events', 'generation', 'id', 'recoveryAtRetirement', 'retiredAt', 'siteId'])
  }
}

test('intersects recovery state with existing filters before paging and binds cursors to the result', t => {
  const { run, sql, auditCounts } = fixture(t)
  const matching = Array.from({ length: 21 }, (_, index) => device(index))
  const decoys = [device(21, { site: 'south' }), device(22, { generation: 1 }), device(23, { id: 'other' })]
  const earlier = device(24)
  const unknown = device(25)
  const confirmed = device(26)
  const fleet = [...matching, ...decoys, unknown, confirmed]
  run([...fleet, earlier], registry => {
    for (const { id } of [...matching, ...decoys, earlier]) recordRecovery(registry, id)
    recordRecovery(registry, confirmed.id, 'confirmed')
  })
  run(fleet)
  t.mock.timers.setTime(Date.parse('2026-01-02T00:00:00.123Z'))

  run([], registry => {
    const filters = {
      q: 'PC', site: 'north', generation: '2', retiredFrom: '2026-01-02', retiredTo: '2026-01-02',
    }
    const first = read(registry, { ...filters, ...pending })
    assertPage(first, 'pending', 21, matching.slice(1).reverse().map(row => row.id))
    assert.ok(first.nextCursor)
    const cursor = first.nextCursor
    const second = read(registry, { ...filters, ...pending, cursor })
    assertPage(second, 'pending', 21, [matching[0].id])
    assert.equal(second.nextCursor, null)

    for (const state of ['unknown', 'confirmed']) {
      const query = { ...filters, ...recovery, recoveryState: state }
      const expected = state === 'unknown' ? unknown : confirmed
      const page = read(registry, query)
      assertPage(page, state, 1, [expected.id])
      assert.equal(page.nextCursor, null)
      assert.throws(() => read(registry, { ...query, cursor }), expired)
    }
    const empty = read(registry, { ...filters, ...pending, q: unknown.id })
    assertPage(empty, 'pending', 0, [])
    assert.equal(empty.nextCursor, null)

    for (const mode of [{}, recovery]) {
      const unfiltered = read(registry, { ...filters, ...mode })
      assert.equal(unfiltered.total, 23)
      assert.ok(unfiltered.nextCursor)
      assert.throws(() => read(registry, { ...filters, ...mode, cursor }), expired)
      assert.throws(() => read(registry, { ...filters, ...pending, cursor: unfiltered.nextCursor }), expired)
    }

    // A retirement with neither reference has the supported legacy unknown state.
    sql(database => {
      for (const table of ['retired_recovery_binding', 'retired_recovery_witness']) {
        assert.equal(database.prepare(`DELETE FROM ${table} WHERE id = ?`).run(matching[0].id).changes, 1)
      }
    })
    assert.throws(() => read(registry, { ...filters, ...pending, cursor }), expired)
    const refreshed = read(registry, { ...filters, ...pending })
    assertPage(refreshed, 'pending', 20, matching.slice(1).reverse().map(row => row.id))
    assert.equal(refreshed.nextCursor, null)
  })
  assert.deepEqual(auditCounts(), [20, 1, 1, 1, 0, 20, 20])
})

test('rejects unauthorized and malformed recovery state requests without an audit row', t => {
  const { run, auditCounts } = fixture(t)
  run([device(0)])
  run([], registry => {
    for (const member of [viewer, { ...viewer, role: 'admin' }]) {
      assert.throws(() => read(registry, pending, member), { status: 403, code: 'forbidden' })
    }
    for (const query of [
      'recoveryState=pending', 'recovery=0&recoveryState=pending',
      'recovery=1&recoveryState=', 'recovery=1&recoveryState=Pending',
      'recovery=1&recoveryState=pending%20', 'recovery=1&recoveryState=pending%0A',
      'recovery=1&recoveryState=missing', 'recovery=1&recoveryState=pending&recoveryState=pending',
    ]) {
      assert.throws(() => read(registry, query), { status: 400, code: 'invalid-query' }, query)
    }
  })
  assert.deepEqual(auditCounts(), [])
})

test('rejects inconsistent evidence beyond the first page without auditing the failed read', t => {
  const { run, sql, auditCounts } = fixture(t)
  const fleet = Array.from({ length: 21 }, (_, index) => device(index))
  run(fleet, registry => recordRecovery(registry, 'pc0'))
  run([])
  assert.equal(sql(database => database.prepare(
    "DELETE FROM field_recovery_audit WHERE id = 'pc0' AND action = 'request'",
  ).run().changes), 1)

  run([], registry => {
    const first = read(registry, recovery)
    assert.equal(Object.hasOwn(first, 'recoveryState'), false)
    assert.equal(first.total, 21)
    assert.deepEqual(first.items.map(row => [row.id, row.recoveryAtRetirement]),
      fleet.slice(1).reverse().map(row => [row.id, 'unknown']))
    assert.ok(first.nextCursor)
    const unavailable = { status: 503, code: 'unavailable' }
    assert.throws(() => read(registry, { ...recovery, cursor: first.nextCursor }), unavailable)
    assert.throws(() => read(registry, { ...recovery, recoveryState: 'unknown' }), unavailable)
    assert.deepEqual(auditCounts(), [20])

    // Search excludes the inconsistent retirement before recovery evidence is read.
    const narrowed = read(registry, { ...recovery, recoveryState: 'unknown', q: 'pc1' })
    const expected = fleet.filter(row => row.id.startsWith('pc1')).reverse().map(row => row.id)
    assertPage(narrowed, 'unknown', 11, expected)
    assert.equal(narrowed.nextCursor, null)
  })
  assert.deepEqual(auditCounts(), [20, 11])
})
