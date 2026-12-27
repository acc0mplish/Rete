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
const planned = Array.from({ length: 19 }, (_, index) => ({
  id: `p_${String(index).padStart(2, '0')}`, name: `Planned ${index}`, site: 's1',
}))
const registered = (id, site = 's1', generation = 1) => ({
  id, name: `Configured ${id}`, site, generation,
  fingerprint: Buffer.from(`${id}:${generation}`).toString('hex').padEnd(64, '0'),
})
const devices = [registered('A', 's2'), registered('z')]
const expired = { status: 400, code: 'cursor-expired' }

function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), 'rete-onboarding-'))
  const db = join(directory, 'registry.sqlite')
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  return {
    run(inspect, overrides = {}) {
      const registry = createRegistry({
        db, devices, sites, plannedAssets: planned,
        members: [admin, otherAdmin, viewer],
        organization: { id: 'org', label: 'Organization' },
        collectionOutages: [{ site: 's2', lastConfirmedAt: null }],
        ...overrides,
      })
      try {
        inspect(registry)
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
  return registry.onboarding(member, new URLSearchParams(query))
}

test('projects exact fields and pages 21 results in ASCII order with scoped filters', t => {
  fixture(t).run(registry => {
    const page = read(registry)
    assert.deepEqual(Object.keys(page), ['scopeRevision', 'total', 'items', 'nextCursor'])
    assert.equal(page.scopeRevision, registry.me(admin).scopeRevision)
    assert.equal(page.total, 21)
    assert.deepEqual(page.items.map(row => row.id), ['A', ...planned.map(row => row.id)])
    assert.deepEqual(page.items[0], {
      id: 'A', name: 'Configured A', siteId: 's2', generation: 1,
      stage: 'awaiting', collectionOutage: true,
    })
    assert.deepEqual(page.items[1], {
      id: 'p_00', name: 'Planned 0', siteId: 's1', generation: null,
      stage: 'planned', collectionOutage: false,
    })
    assert.ok(page.nextCursor.length <= 512)
    const next = read(registry, { cursor: page.nextCursor })
    assert.equal(next.total, 21)
    assert.deepEqual(next.items.map(row => row.id), ['z'])
    assert.equal(next.nextCursor, null)
    assert.deepEqual(read(registry, { site: 's2', stage: 'awaiting', q: 'a' }).items, [page.items[0]])
    assert.equal(read(registry, { q: 'P_', stage: 'planned' }).total, 19)
    assert.equal(read(registry, { site: 'missing' }).total, 0)
    assert.equal(read(registry, { site: 's1', q: 'a' }).total, 0)
    assert.equal(read(registry, { stage: 'suspended' }).total, 0)
    assert.equal(read(registry, { q: 'Configured' }).total, 0)
  })
})

test('revalidates administrator identity before parsing strict query parameters', t => {
  fixture(t).run(registry => {
    assert.throws(() => read(registry, 'unknown=x', null), { status: 401, code: 'unauthenticated' })
    assert.throws(() => read(registry, 'unknown=x', { ...viewer, role: 'admin' }),
      { status: 403, code: 'forbidden' })
    assert.throws(() => read(registry, {}, { ...admin, subject: 'wrong' }),
      { status: 403, code: 'no-membership' })
    for (const query of [
      'q=', 'site=', 'stage=', 'cursor=', 'q=a&q=a', 'site=s1&site=s2',
      'stage=planned&stage=awaiting', 'cursor=a&cursor=b', 'stage=Awaiting',
      'unknown=x', 'q=%C3%A9', 'q=x%0A', `q=${'a'.repeat(65)}`,
    ]) {
      assert.throws(() => read(registry, query), { status: 400, code: 'invalid-query' })
    }
  })
})

test('binds cursors to principal, filters, signature and original five-minute lifetime', t => {
  fixture(t).run(registry => {
    const clock = t.mock.method(Date, 'now', () => 1_000_000)
    const { nextCursor: cursor } = read(registry)
    const altered = (cursor[0] === 'A' ? 'B' : 'A') + cursor.slice(1)
    for (const query of [
      { cursor: altered }, { cursor: 'a'.repeat(513) }, { cursor, q: 'a' },
      { cursor, site: 's1' }, { cursor, stage: 'suspended' },
    ]) {
      assert.throws(() => read(registry, query), expired)
    }
    assert.throws(() => read(registry, { cursor }, otherAdmin), expired)
    clock.mock.mockImplementation(() => 1_299_999)
    assert.equal(read(registry, { cursor }).items.length, 1)
    clock.mock.mockImplementation(() => 1_300_000)
    assert.throws(() => read(registry, { cursor }), expired)
  })
})

test('tracks suspension, resumption and first report independently of collection outage', t => {
  fixture(t).run(registry => {
    const [device] = devices
    const report = { id: device.id, generation: 1, sequence: 1, os: 'linux', version: '1.0.0' }
    const control = action => registry.controlReport(admin, device.id, {
      action, revision: registry.detail(admin, device.id).device.reportControl.revision,
    })
    const initial = read(registry).nextCursor
    control('suspend')
    assert.throws(() => read(registry, { cursor: initial }), expired)
    assert.deepEqual(read(registry, { stage: 'suspended' }).items, [{
      id: 'A', name: 'Configured A', siteId: 's2', generation: 1,
      stage: 'suspended', collectionOutage: true,
    }])
    assert.throws(() => registry.report(device.fingerprint, report), { status: 403, code: 'forbidden' })
    const suspended = read(registry).nextCursor
    control('resume')
    assert.throws(() => read(registry, { cursor: suspended }), expired)
    assert.throws(() => read(registry, { cursor: initial }), expired)
    assert.equal(read(registry, { stage: 'awaiting' }).total, 2)
    const resumed = read(registry).nextCursor
    assert.deepEqual(registry.report(device.fingerprint, report), { accepted: true })
    assert.throws(() => read(registry, { cursor: resumed }), expired)
    assert.equal(read(registry).total, 20)
    assert.equal(read(registry, { site: 's2' }).total, 0)
  })
})

test('excludes retired and stale bindings and shows planned registration and re-enrollment', t => {
  const { run, sql } = fixture(t)
  run(registry => {
    const cursor = read(registry).nextCursor
    sql(`UPDATE assignment SET generation = 2 WHERE id = 'A';
      INSERT INTO installation (id, generation, fingerprint, active)
      VALUES ('ghost', 1, 'unconfigured', 1);
      INSERT INTO assignment (id, site, generation, binding)
      VALUES ('ghost', 's1', 1, 'unconfigured');`)
    assert.equal(read(registry, { stage: 'awaiting' }).total, 1)
    assert.equal(read(registry, { q: 'ghost' }).total, 0)
    assert.throws(() => read(registry, { cursor }), expired)
    sql("UPDATE assignment SET generation = 1 WHERE id = 'A'")
  })
  const newDevice = registered('p_00')
  run(registry => {
    assert.equal(read(registry, { q: 'p_00', stage: 'planned' }).total, 0)
    assert.equal(read(registry, { q: 'p_00', stage: 'awaiting' }).items[0].name, newDevice.name)
    assert.equal(read(registry, { site: 's2' }).total, 0)
    assert.equal(registry.retired(admin, new URLSearchParams({ q: 'A' })).items[0].id, 'A')
    const old = devices[1]
    registry.controlReport(admin, old.id, {
      action: 'suspend', revision: registry.detail(admin, old.id).device.reportControl.revision,
    })
  }, { plannedAssets: planned.slice(1), devices: [devices[1], newDevice] })
  run(registry => {
    const [row] = read(registry, { q: 'z' }).items
    assert.equal(row.generation, 2)
    assert.equal(row.stage, 'awaiting')
  }, { plannedAssets: planned.slice(1), devices: [registered('z', 's1', 2), newDevice] })
})
