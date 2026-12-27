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
