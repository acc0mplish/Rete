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
    assert.throws(() => read(registry, 'age=', null), { status: 401, code: 'unauthenticated' })
    assert.throws(() => read(registry, 'age=', { ...viewer, role: 'admin' }),
      { status: 403, code: 'forbidden' })
    assert.throws(() => read(registry, {}, { ...admin, subject: 'wrong' }),
      { status: 403, code: 'no-membership' })
    for (const query of [
      'q=', 'site=', 'stage=', 'cursor=', 'q=a&q=a', 'site=s1&site=s2',
      'stage=planned&stage=awaiting', 'cursor=a&cursor=b', 'stage=Awaiting',
      'unknown=x', 'q=%C3%A9', 'q=x%0A', `q=${'a'.repeat(65)}`,
      'collection=', 'collection=unknown', 'collection=All', 'collection=all&%63ollection=outage',
      'stage=awaiting&collection=all&age=', 'stage=awaiting&collection=all&age=Day',
      'stage=awaiting&collection=all&age=all&%61ge=day', 'stage=awaiting&age=day',
      'collection=all&age=day', 'stage=planned&collection=all&age=all',
      'stage=suspended&collection=all&age=unknown',
    ]) {
      assert.throws(() => read(registry, query), { status: 400, code: 'invalid-query' })
    }
  })
})

test('counts all six onboarding groups before stage, collection and paging', t => {
  const assets = [...planned, { id: 'p_outage', name: 'Planned outage', site: 's2' }]
  const fleet = [...devices, registered('suspended_1'), registered('suspended_2', 's2')]
  fixture(t).run(registry => {
    for (const device of fleet.slice(2)) {
      registry.controlReport(admin, device.id, {
        action: 'suspend', revision: registry.detail(admin, device.id).device.reportControl.revision,
      })
    }
    const counts = {
      planned: { outage: 1, unflagged: 19 },
      awaiting: { outage: 1, unflagged: 1 },
      suspended: { outage: 1, unflagged: 1 },
    }
    const all = read(registry, { collection: 'all' })
    assert.equal(all.total, 24)
    assert.equal(all.items.length, 20)
    assert.deepEqual(all.counts, counts)
    const next = read(registry, { collection: 'all', cursor: all.nextCursor })
    assert.equal(next.total, 24)
    assert.equal(next.items.length, 4)
    assert.equal(next.nextCursor, null)
    assert.deepEqual(next.counts, counts)
    for (const [stage, groups] of Object.entries(counts)) {
      for (const [collection, total] of Object.entries(groups)) {
        const page = read(registry, { stage, collection })
        assert.deepEqual(page.counts, counts)
        assert.equal(page.total, total)
        assert.equal(page.items.length, total)
        for (const item of page.items) {
          assert.equal(item.stage, stage)
          assert.equal(item.collectionOutage, collection === 'outage')
        }
      }
    }
    const empty = read(registry, { collection: 'outage', stage: 'awaiting', q: 'P_', site: 's1' })
    const zeros = {
      planned: { outage: 0, unflagged: 0 },
      awaiting: { outage: 0, unflagged: 0 },
      suspended: { outage: 0, unflagged: 0 },
    }
    assert.deepEqual(empty.items, [])
    assert.equal(empty.total, 0)
    assert.deepEqual(empty.counts, { ...zeros, planned: { outage: 0, unflagged: 19 } })
    assert.deepEqual(read(registry, { collection: 'all', site: 'missing' }).counts, zeros)
    assert.throws(() => read(registry, { cursor: all.nextCursor }), expired)
    assert.throws(() => read(registry, { collection: 'unflagged', cursor: all.nextCursor }), expired)
    assert.throws(() => read(registry, { collection: 'all', cursor: read(registry).nextCursor }), expired)
  }, { plannedAssets: assets, devices: fleet })
})

test('onboarding cursor detects selected binding and control changes but ignores rows outside q and site', t => {
  const outsideQuery = registered('outside')
  const outsideSite = registered('p_remote', 's2')
  const selected = registered('p_registered')
  const assets = [...planned, { id: 'p_extra', name: 'Extra', site: 's1' }]
  const { run, sql } = fixture(t)
  run(registry => {
    const filters = { collection: 'all', q: 'p_', site: 's1' }
    const page = read(registry, filters)
    const next = { ...filters, cursor: page.nextCursor }
    assert.ok(next.cursor)
    assert.deepEqual(read(registry, next).items.map(item => item.id), [selected.id])

    for (const device of [outsideQuery, outsideSite]) {
      assert.deepEqual(registry.report(device.fingerprint, {
        id: device.id, generation: 1, sequence: 1, os: 'linux', version: '1.0.0',
      }), { accepted: true })
      assert.deepEqual(read(registry, next).counts, page.counts)
      assert.deepEqual(read(registry, next).items.map(item => item.id), [selected.id])
    }

    sql("UPDATE assignment SET binding = 'updated' WHERE id = 'p_registered'")
    const rebound = read(registry, filters)
    assert.deepEqual(rebound.counts, page.counts)
    assert.throws(() => read(registry, next), expired)

    for (const action of ['suspend', 'resume']) {
      registry.controlReport(admin, selected.id, {
        action, revision: registry.detail(admin, selected.id).device.reportControl.revision,
      })
    }
    const resumed = read(registry, filters)
    assert.deepEqual(resumed.counts, rebound.counts)
    assert.deepEqual(resumed.items, rebound.items)
    assert.throws(() => read(registry, { ...filters, cursor: rebound.nextCursor }), expired)
  }, { plannedAssets: assets, devices: [selected, outsideQuery, outsideSite] })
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
    control('suspend')
    const afterReport = read(registry, { collection: 'outage', stage: 'suspended' })
    assert.equal(afterReport.total, 0)
    assert.deepEqual(afterReport.counts, {
      planned: { outage: 0, unflagged: 19 },
      awaiting: { outage: 0, unflagged: 1 },
      suspended: { outage: 0, unflagged: 0 },
    })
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
  assert.throws(() => run(() => {}), { status: 503 })
  sql(`DELETE FROM assignment WHERE id = 'ghost';
    DELETE FROM installation WHERE id = 'ghost';`)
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
