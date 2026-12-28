import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { createRegistry } from './registry.mjs'

const admin = { id: 'admin', role: 'admin', label: 'Admin', issuer: 'issuer', subject: 'a', sites: [] }
const otherAdmin = { ...admin, id: 'other', subject: 'b' }
const viewer = { ...admin, id: 'viewer', role: 'viewer', subject: 'v', sites: ['s1'] }
const sites = [{ id: 's1', label: 'Seoul' }, { id: 's2', label: 'Busan' }]
const device = (index, site = 's1', generation = 1) => ({
  id: `Device_${index}`, name: 'Private display name', site, generation,
  fingerprint: (index * 100 + generation).toString(16).padStart(64, '0'),
})
const invalidQuery = { status: 400, code: 'invalid-query' }
const expired = { status: 400, code: 'cursor-expired' }

function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), 'rete-retired-'))
  const db = join(directory, 'registry.sqlite')
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  return {
    run(devices, inspect = () => {}, currentSites = sites) {
      const registry = createRegistry({
        db, devices, sites: currentSites, members: [admin, otherAdmin, viewer],
        organization: { id: 'org', label: 'Organization' },
      })
      try {
        return inspect(registry)
      } finally {
        registry.close()
      }
    },
    sql(statement) {
      const database = new DatabaseSync(db)
      try {
        database.exec(statement)
      } finally {
        database.close()
      }
    },
  }
}

function read(registry, query = {}, member = admin) {
  return registry.retired(member, new URLSearchParams(query))
}

test('matches the last retired generation after a replacement and keeps earlier history', t => {
  const { run } = fixture(t)
  run([device(1), device(2), device(3, 's1', Number.MAX_SAFE_INTEGER)])
  run([device(1, 's1', 2), device(2), device(3, 's1', Number.MAX_SAFE_INTEGER)])
  run([], registry => {
    const page = read(registry, { generation: '2' })
    assert.equal(page.generation, 2)
    assert.equal(page.total, 1)
    assert.equal(page.items.length, 1)
    const [row] = page.items
    assert.equal(row.id, 'Device_1')
    assert.equal(row.generation, 2)
    assert.deepEqual(row.events.map(({ kind, generation }) => [kind, generation]), [
      ['retired', 2], ['replaced', 2], ['registered', 1],
    ])
    assert.deepEqual(read(registry, { generation: '1' }).items.map(item => item.id), ['Device_2'])
    const max = read(registry, { generation: String(Number.MAX_SAFE_INTEGER) })
    assert.equal(max.generation, Number.MAX_SAFE_INTEGER)
    assert.deepEqual(max.items.map(item => item.id), ['Device_3'])
    const empty = read(registry, { generation: '3' })
    assert.equal(empty.generation, 3)
    assert.equal(empty.total, 0)
    assert.deepEqual(empty.items, [])
  })
})

test('intersects retired generation with search, site and KST dates before paging', t => {
  const { run, sql } = fixture(t)
  const fleet = Array.from({ length: 21 }, (_, index) => device(index, 's1', 2))
  run([...fleet, device(21, 's2', 2), device(22, 's1', 2), device(23),
    { ...device(24, 's1', 2), id: 'Other_24' }])
  run([])
  sql(`
    UPDATE enrollment_event SET recorded_at = CASE id
      WHEN 'Device_22' THEN '2024-02-29T15:00:00.000Z'
      ELSE '2024-02-28T15:00:00.000Z'
    END WHERE kind = 'retired';
  `)
  run([], registry => {
    const query = { q: 'dEVICE_', site: 's1', retiredFrom: '2024-02-29', retiredTo: '2024-02-29' }
    const first = read(registry, { ...query, generation: '2' })
    assert.equal(first.total, 21)
    assert.deepEqual(first.items.map(({ id, generation }) => [id, generation]),
      fleet.slice(1).reverse().map(({ id, generation }) => [id, generation]))
    assert.ok(first.nextCursor)
    const second = read(registry, { ...query, generation: '2', cursor: first.nextCursor })
    assert.equal(second.generation, 2)
    assert.equal(second.total, 21)
    assert.deepEqual(second.items.map(row => row.id), ['Device_0'])
    assert.equal(second.nextCursor, null)
    const legacy = read(registry, query)
    assert.deepEqual(Object.keys(legacy).sort(), ['items', 'nextCursor', 'scopeRevision', 'total'])
    assert.equal(legacy.total, 22)
    assert.equal(legacy.items[0].id, 'Device_23')
    assert.throws(() => read(registry, { ...query, generation: '1', cursor: first.nextCursor }), expired)
  })
  // Leave identical matching rows with and without the generation condition.
  sql("UPDATE enrollment_event SET recorded_at = '2024-02-29T15:00:00.000Z' WHERE id = 'Device_23' AND kind = 'retired'")
  run([], registry => {
    const query = { q: 'device_', site: 's1', retiredTo: '2024-02-29' }
    const legacy = read(registry, query)
    const filtered = read(registry, { ...query, generation: '2' })
    assert.equal(legacy.total, filtered.total)
    assert.deepEqual(legacy.items, filtered.items)
    assert.ok(legacy.nextCursor)
    assert.ok(filtered.nextCursor)
    assert.throws(() => read(registry, { ...query, cursor: filtered.nextCursor }), expired)
    assert.throws(() => read(registry, { ...query, generation: '2', cursor: legacy.nextCursor }), expired)
  })
})

test('pages retired installations in stable order with scoped filters and event projections', t => {
  const { run } = fixture(t)
  const fleet = Array.from({ length: 22 }, (_, index) => device(index, index % 2 ? 's1' : 's2'))
  run(fleet)
  run([], registry => {
    const first = read(registry)
    assert.equal(first.scopeRevision, registry.me(admin).scopeRevision)
    assert.equal(first.total, 22)
    assert.deepEqual(first.items.map(row => row.id), fleet.slice(2).reverse().map(row => row.id))
    assert.ok(first.nextCursor.length <= 512)
    const second = read(registry, { cursor: first.nextCursor })
    assert.equal(second.total, 22)
    assert.deepEqual(second.items.map(row => row.id), ['Device_1', 'Device_0'])
    assert.equal(second.nextCursor, null)
    const [row] = read(registry, { q: 'dEVICE_2', site: 's1' }).items
    assert.deepEqual(Object.keys(row), ['id', 'generation', 'siteId', 'retiredAt', 'events'])
    assert.equal(row.id, 'Device_21')
    assert.deepEqual(row.events.map(event => event.kind), ['retired', 'registered'])
    assert.deepEqual(row.events[0], {
      kind: 'retired', generation: row.generation, siteId: row.siteId, recordedAt: row.retiredAt,
    })
    assert.equal(read(registry, { site: 'missing' }).total, 0)
    assert.equal(read(registry, { q: '_' }).total, 22)
    assert.equal(registry.list(admin, new URLSearchParams()).total, 0)
  })
})

test('uses latest insertion, excludes reactivated and legacy rows, and filters history before its limit', t => {
  const { run, sql } = fixture(t)
  for (let index = 0; index <= 40; index++) {
    run([device(1, index % 2 ? 's2' : 's1'), device(2), device(3), device(4, 's2')])
  }
  run([])
  sql("DELETE FROM enrollment_event WHERE id = 'Device_3'")
  sql("UPDATE enrollment_event SET recorded_at = '2000-01-01T00:00:00.000Z' WHERE id = 'Device_1' AND kind = 'retired'")
  run([device(2, 's1', 2)], registry => {
    const { total, items: [row] } = read(registry)
    assert.equal(total, 1)
    assert.equal(row.id, 'Device_1')
    assert.equal(row.events.length, 20)
    assert.ok(row.events.every(event => event.siteId === 's1'))
    assert.equal(row.events[0].kind, 'retired')
    assert.equal(row.events[0].recordedAt, row.retiredAt)
  }, sites.slice(0, 1))
})

test('revalidates administrator access and rejects invalid queries', t => {
  const { run } = fixture(t)
  run([], registry => {
    assert.throws(() => read(registry, { unknown: 'x' }, null), { status: 401, code: 'unauthenticated' })
    assert.throws(() => read(registry, {}, { ...viewer, role: 'admin' }), { status: 403, code: 'forbidden' })
    assert.throws(() => read(registry, {}, { ...admin, subject: 'wrong' }), { status: 403, code: 'no-membership' })
    for (const params of ['q=', 'site=', 'cursor=', 'q=x&q=y', 'limit=20', 'q=%C3%A9', 'q=x%0A', `q=${'x'.repeat(65)}`]) {
      assert.throws(() => registry.retired(admin, new URLSearchParams(params)), invalidQuery)
    }
    for (const generation of ['', '0', '01', '+1', '-1', '1.0', '1e1', ' 1', '1 ', '1\n', '１', '9007199254740992']) {
      assert.throws(() => read(registry, { generation }), invalidQuery, JSON.stringify(generation))
    }
    assert.throws(() => read(registry, [['generation', '1'], ['generation', '1']]), invalidQuery)
    assert.throws(() => read(registry, { generation: '1' }, null), { status: 401, code: 'unauthenticated' })
    assert.throws(() => read(registry, { generation: '1' }, viewer), { status: 403, code: 'forbidden' })
  })
})

test('invalidates altered, expired, differently scoped and stale cursors', t => {
  const { run, sql } = fixture(t)
  run(Array.from({ length: 21 }, (_, index) => device(index)))
  run([], registry => {
    const clock = t.mock.method(Date, 'now', () => 1_000_000)
    const { nextCursor: cursor } = read(registry)
    const changed = (cursor[0] === 'A' ? 'B' : 'A') + cursor.slice(1)
    for (const query of [{ cursor: changed }, { cursor: 'a'.repeat(513) }, { cursor, q: 'device' }, { cursor, site: 's1' }]) {
      assert.throws(() => read(registry, query), expired)
    }
    assert.throws(() => read(registry, { cursor }, otherAdmin), expired)
    clock.mock.mockImplementation(() => 1_300_000)
    assert.throws(() => read(registry, { cursor }), expired)
    clock.mock.mockImplementation(() => 1_000_000)
    sql("UPDATE installation SET active = 1 WHERE id = 'Device_0'")
    assert.throws(() => read(registry, { cursor }), expired)
  })
})

test('filters the last retirement by inclusive Korean leap-day boundaries and keeps scoped history', t => {
  const { run, sql } = fixture(t)
  run([device(1), device(2), device(3), device(4), device(5, 's2'), device(6), device(12)])
  run([])
  sql(`
    UPDATE enrollment_event SET recorded_at = CASE id
      WHEN 'Device_1' THEN '2024-02-28T14:59:59.999Z'
      WHEN 'Device_2' THEN '2024-02-28T15:00:00.000Z'
      WHEN 'Device_3' THEN '2024-02-29T14:59:59.999Z'
      WHEN 'Device_4' THEN '2024-02-29T15:00:00.000Z'
      WHEN 'Device_12' THEN '2024-02-29T00:00:00.001Z'
      ELSE '2024-02-29T00:00:00.000Z'
    END WHERE kind = 'retired';
    UPDATE enrollment_event SET recorded_at = '2024-02-01T00:00:00.000Z'
    WHERE kind = 'registered';
  `)
  run([device(6, 's1', 2)], registry => {
    const day = '2024-02-29'
    const dates = { retiredFrom: day, retiredTo: day }
    const ids = query => read(registry, query).items.map(row => row.id)
    assert.deepEqual(ids(dates), ['Device_3', 'Device_12', 'Device_5', 'Device_2'])
    assert.deepEqual(ids({ retiredFrom: day }), ['Device_4', ...ids(dates)])
    assert.deepEqual(ids({ retiredTo: day }), [...ids(dates), 'Device_1'])
    assert.deepEqual(ids({ ...dates, q: 'dEVICE_1', site: 's1' }), ['Device_12'])
    assert.deepEqual(ids({ ...dates, site: 's2' }), ['Device_5'])
    assert.deepEqual(ids({ ...dates, q: 'Device_12', site: 's2' }), [])

    const [row] = read(registry, { ...dates, q: 'Device_2' }).items
    assert.deepEqual(row.events, [
      { kind: 'retired', generation: 1, siteId: 's1', recordedAt: '2024-02-28T15:00:00.000Z' },
      { kind: 'registered', generation: 1, siteId: 's1', recordedAt: '2024-02-01T00:00:00.000Z' },
    ])
    assert.throws(() => read(registry, dates, null), { status: 401, code: 'unauthenticated' })
    assert.throws(() => read(registry, dates, viewer), { status: 403, code: 'forbidden' })
  })
  run([device(6, 's1', 2)], registry => {
    assert.deepEqual(read(registry, { retiredTo: '2024-02-29', site: 's2' }).items, [])
  }, sites.slice(0, 1))
})

test('rejects invalid retirement dates and accepts the supported year limits', t => {
  const { run, sql } = fixture(t)
  run([device(1), device(2), device(3)])
  run([])
  sql(`
    UPDATE enrollment_event SET recorded_at = CASE id
      WHEN 'Device_1' THEN '0000-12-31T15:00:00.000Z'
      WHEN 'Device_2' THEN '1900-02-28T15:00:00.000Z'
      ELSE '9999-12-31T14:59:59.999Z'
    END WHERE kind = 'retired';
  `)
  run([], registry => {
    for (const key of ['retiredFrom', 'retiredTo']) {
      for (const value of [
        '', ' 2024-02-29', '2024-02-29 ', '2024-02-29\n', '2024-2-29', '24-02-29',
        '2024-02-29T00:00:00Z', '2024-00-01', '2024-01-00', '2024-04-31',
        '2024-13-01', '2023-02-29', '1900-02-29', '0000-12-31', '10000-01-01',
      ]) {
        assert.throws(() => read(registry, { [key]: value }), invalidQuery, JSON.stringify([key, value]))
      }
      const duplicates = [[key, '2024-02-29'], [key, '2024-02-29']]
      assert.throws(() => read(registry, duplicates), invalidQuery)
    }
    assert.throws(() => read(registry, { retiredFrom: '2024-03-01', retiredTo: '2024-02-29' }), invalidQuery)
    for (const [day, id] of [
      ['0001-01-01', 'Device_1'],
      ['1900-03-01', 'Device_2'],
      ['9999-12-31', 'Device_3'],
    ]) {
      assert.deepEqual(
        read(registry, { retiredFrom: day, retiredTo: day }).items.map(row => row.id),
        [id],
      )
    }
    assert.equal(read(registry, { retiredFrom: '2000-02-29', retiredTo: '9999-12-31' }).total, 1)
  })
})

test('applies the retirement window before totals and paging and binds both dates to the cursor', t => {
  const { run, sql } = fixture(t)
  const fleet = Array.from({ length: 23 }, (_, index) => device(index))
  run(fleet)
  run([])
  sql(`
    UPDATE enrollment_event SET recorded_at = CASE id
      WHEN 'Device_21' THEN '2024-02-28T14:59:59.999Z'
      WHEN 'Device_22' THEN '2024-02-29T15:00:00.000Z'
      ELSE '2024-02-29T00:00:00.000Z'
    END WHERE kind = 'retired';
  `)
  run([], registry => {
    const dates = { retiredFrom: '2024-02-29', retiredTo: '2024-02-29' }
    const first = read(registry, dates)
    assert.equal(first.total, 21)
    assert.deepEqual(first.items.map(row => row.id), fleet.slice(1, 21).reverse().map(row => row.id))
    assert.ok(first.nextCursor)
    const second = read(registry, { ...dates, cursor: first.nextCursor })
    assert.equal(second.total, 21)
    assert.deepEqual(second.items.map(row => row.id), ['Device_0'])
    assert.equal(second.nextCursor, null)
  })
  sql("UPDATE enrollment_event SET recorded_at = '2024-02-29T00:00:00.000Z' WHERE kind = 'retired'")
  run([], registry => {
    const dates = { retiredFrom: '2024-02-29', retiredTo: '2024-02-29' }
    const baseline = read(registry, dates)
    const noDates = read(registry)
    assert.ok(baseline.nextCursor)
    assert.ok(noDates.nextCursor)
    for (const query of [
      {},
      { retiredFrom: dates.retiredFrom },
      { retiredTo: dates.retiredTo },
      { ...dates, retiredFrom: '2024-02-28' },
      { ...dates, retiredTo: '2024-03-01' },
    ]) {
      const sameRows = read(registry, query)
      assert.equal(sameRows.total, baseline.total)
      assert.deepEqual(sameRows.items, baseline.items)
      assert.throws(() => read(registry, { ...query, cursor: baseline.nextCursor }), expired)
    }
    assert.throws(() => read(registry, { ...dates, cursor: noDates.nextCursor }), expired)
  })
})
