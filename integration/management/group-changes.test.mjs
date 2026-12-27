import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { createRegistry } from './registry.mjs'
import { actorHash } from './registry/receipts.mjs'

const admin = { id: 'admin', role: 'admin', issuer: 'issuer', subject: 'admin-subject', label: 'Admin', sites: [] }
const otherAdmin = { ...admin, id: 'other', subject: 'other-subject' }
const viewer = { ...admin, id: 'viewer', role: 'viewer', subject: 'viewer-subject', sites: ['a'] }
const asOf = '2026-01-01T00:20:00.000Z'
const notFound = { status: 404, code: 'not-found' }

const device = (id, site, digit, generation = 1) =>
  ({ id, site, generation, fingerprint: digit.repeat(64), name: 'Private device name' })

function fixture(t) {
  t.mock.timers.enable({ apis: ['Date'], now: new Date(asOf) })
  const directory = mkdtempSync(join(tmpdir(), 'rete-group-changes-'))
  const db = join(directory, 'fleet.sqlite')
  t.after(() => rmSync(directory, { force: true, recursive: true }))
  return {
    run(devices, inspect) {
      const registry = createRegistry({
        db, devices, members: [admin, otherAdmin, viewer],
        organization: { id: 'org', label: 'Organization' },
        sites: ['a', 'b', 'empty'].map(id => ({ id, label: id })),
      })
      try {
        inspect(registry)
      } finally {
        registry.close()
      }
    },
    sql(inspect) {
      const database = new DatabaseSync(db)
      try {
        return inspect(database)
      } finally {
        database.close()
      }
    },
  }
}

const read = (registry, query = { site: 'a' }, member = admin) =>
  registry.groupChanges(member, new URLSearchParams(query))
const detail = (registry, id) => registry.detail(admin, id).device
const assign = (registry, id, changes, member = admin) =>
  registry.assign(member, { targets: [{ id, editVersion: detail(registry, id).editVersion }], changes })
const event = (id, fields, actorId = admin.id, generation = 1) => ({ id, generation, actorId, receivedAt: asOf, fields })

test('current group includes prior group activity, scoped by site, and projects only changed field names', t => {
  fixture(t).run([device('pc1', 'a', '1'), device('pc2', 'b', '2'), device('pc3', 'a', '3')], registry => {
    const changes = { alias: 'Private alias', group: 'Shared label', owner: 'Private owner', tags: ['Private tag'] }
    assert.deepEqual(assign(registry, 'pc1', changes), { updated: 1 })
    assert.deepEqual(assign(registry, 'pc1', changes), { updated: 0 })
    const originalGroup = detail(registry, 'pc1').group.id
    assign(registry, 'pc2', { group: 'Shared label' })
    const groupB = detail(registry, 'pc2').group.id
    assert.throws(() => read(registry, { site: 'a', group: groupB }), notFound)

    assign(registry, 'pc3', { owner: 'Unclassified device owner' })
    assign(registry, 'pc1', { alias: changes.alias, group: 'Destination' }, otherAdmin)
    const group = detail(registry, 'pc1').group.id
    assert.throws(() => read(registry, { site: 'a', group: originalGroup }), notFound)
    const items = [event('pc1', ['group'], otherAdmin.id), event('pc1', Object.keys(changes))]
    assert.deepEqual(read(registry, { site: 'a', group, field: 'group', device: 'pc1' }), {
      scopeRevision: registry.me(admin).scopeRevision, asOf, siteId: 'a', groupId: group,
      field: 'group', device: 'pc1', hasMore: false, items,
    })
    assert.deepEqual(read(registry).items, [items[0], event('pc3', ['owner']), items[1]])
    assert.deepEqual(read(registry, { site: 'b', group: groupB }).items, [event('pc2', ['group'])])
    assert.deepEqual(read(registry, { site: 'a', group, device: 'pc2', field: 'tags' }).items, [])
  })
})

test('site round trips, replacement and retirement exclude old bindings even when the ID returns', t => {
  const { run } = fixture(t)
  const original = device('pc1', 'a', '1')
  const replacement = device('pc1', 'a', '2', 2)
  const registeredAgain = device('pc1', 'a', '3', 3)
  run([original], registry => assign(registry, 'pc1', { alias: 'First binding' }))
  run([{ ...original, site: 'b' }], registry => {
    assert.deepEqual(read(registry).items, [])
    assert.deepEqual(read(registry, { site: 'b' }).items, [])
    assign(registry, 'pc1', { group: 'Second binding' })
  })
  run([original], registry => {
    assert.deepEqual(read(registry).items, [])
    assert.deepEqual(read(registry, { site: 'b' }).items, [])
    assign(registry, 'pc1', { owner: 'Third binding' })
    assert.deepEqual(read(registry).items, [event('pc1', ['owner'])])
  })
  run([replacement], registry => {
    assert.deepEqual(read(registry).items, [])
    assign(registry, 'pc1', { tags: ['Replacement'] })
    assert.deepEqual(read(registry).items, [event('pc1', ['tags'], admin.id, 2)])
  })
  run([], registry => assert.deepEqual(read(registry).items, []))
  run([registeredAgain], registry => {
    assert.deepEqual(read(registry).items, [])
    assign(registry, 'pc1', { alias: 'Registered again' })
    assert.deepEqual(read(registry).items, [event('pc1', ['alias'], admin.id, 3)])
  })
})

test('filters precede the limit and same-time events retain descending sequence and duplicates', t => {
  const { run, sql } = fixture(t)
  run([device('pc1', 'a', '1'), device('pc2', 'a', '2')], registry => {
    assign(registry, 'pc1', { alias: 'Old match' })
    const newest = []
    for (let index = 0; index < 21; index++) {
      const field = index % 2 === 0 ? 'group' : 'owner'
      assign(registry, 'pc2', { [field]: `Private value ${index}` })
      newest.unshift(event('pc2', [field]))
      if (index === 18) {
        const page = read(registry)
        assert.equal(page.hasMore, false)
        assert.deepEqual(page.items, [...newest, event('pc1', ['alias'])])
      }
      if (index === 19) {
        const page = read(registry)
        assert.equal(page.hasMore, true)
        assert.deepEqual(page.items, newest)
      }
    }
    const page = read(registry)
    assert.equal(page.hasMore, true)
    assert.deepEqual(page.items, newest.slice(0, 20))
    for (const filter of [{ field: 'alias' }, { device: 'pc1' }]) {
      const filtered = read(registry, { site: 'a', ...filter })
      assert.equal(filtered.hasMore, false)
      assert.deepEqual(filtered.items, [event('pc1', ['alias'])])
    }
    assert.deepEqual(sql(db => db.prepare(
      'SELECT returned_count FROM group_changes_read_audit ORDER BY rowid',
    ).all().map(row => row.returned_count)), [20, 20, 20, 1, 1])
  })
})

test('audits successful empty reads with a strict schema and fails when the insert throws or is ignored', t => {
  const { run, sql } = fixture(t)
  run([], registry => {
    assert.deepEqual(read(registry, { site: 'empty' }), {
      scopeRevision: registry.me(admin).scopeRevision, asOf, siteId: 'empty', groupId: null,
      field: null, device: null, hasMore: false, items: [],
    })
    sql(db => {
      assert.equal(db.prepare("SELECT strict FROM pragma_table_list WHERE name = 'group_changes_read_audit'").get().strict, 1)
      assert.deepEqual(db.prepare("SELECT name, \"notnull\" FROM pragma_table_info('group_changes_read_audit')")
        .all().map(row => [row.name, row.notnull]), [
        ['organization_id', 1], ['actor_hash', 1], ['recorded_at', 1], ['returned_count', 1],
      ])
      const insert = db.prepare('INSERT INTO group_changes_read_audit VALUES (?, ?, ?, ?)')
      for (const count of [-1, 21]) assert.throws(() => insert.run('org', actorHash(admin), asOf, count), /CHECK constraint/)
    })

    for (const action of ["ABORT, 'synthetic audit failure'", 'IGNORE']) {
      sql(db => db.exec(`
        CREATE TRIGGER reject_group_changes_read BEFORE INSERT ON group_changes_read_audit
        BEGIN SELECT RAISE(${action}); END
      `))
      assert.throws(() => read(registry))
      sql(db => db.exec('DROP TRIGGER reject_group_changes_read'))
    }
    assert.deepEqual(sql(db => db.prepare('SELECT * FROM group_changes_read_audit').all().map(row => ({ ...row }))), [{
      organization_id: 'org', actor_hash: actorHash(admin), recorded_at: asOf, returned_count: 0,
    }])
  })
})

test('malformed stored field lists fail closed without a successful read audit', t => {
  const { run, sql } = fixture(t)
  run([device('pc1', 'a', '1')], registry => {
    assign(registry, 'pc1', { alias: 'Private alias' })
    for (const fields of ['{malformed', 'null', '[]', '["alias","alias"]', '["private value"]']) {
      sql(db => db.prepare('UPDATE assignment_history SET fields = ?').run(fields))
      assert.throws(() => read(registry))
    }
    assert.equal(sql(db => db.prepare('SELECT count(*) AS count FROM group_changes_read_audit').get().count), 0)
  })
})

test('rejects direct access without current administrator membership', t => {
  fixture(t).run([], registry => {
    assert.throws(() => read(registry, undefined, null), { status: 401, code: 'unauthenticated' })
    assert.throws(() => read(registry, undefined, { ...viewer, role: 'admin' }), { status: 403, code: 'forbidden' })
    assert.throws(() => read(registry, undefined, { ...admin, subject: 'changed' }), { status: 403, code: 'no-membership' })
  })
})
