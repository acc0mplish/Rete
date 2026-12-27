import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { createRegistry } from './registry.mjs'
import { actorHash } from './registry/receipts.mjs'

const admin = { id: 'admin', issuer: 'issuer', subject: 'admin', role: 'admin', label: 'Admin', sites: [] }
const viewer = { ...admin, id: 'viewer', subject: 'viewer', role: 'viewer', sites: ['a'] }
const asOf = '2026-12-28T00:00:00.000Z'
const future = '2026-12-28T00:00:00.001Z'
const zero = { inventory: 0, policy: 0, watches: 0 }
const invalid = { status: 400, code: 'invalid-assignment' }
const missing = { status: 404, code: 'not-found' }
const stale = { status: 409, code: 'stale-assignment' }

function fixture(t, deviceCount = 4) {
  t.mock.timers.enable({ apis: ['Date'], now: new Date(asOf) })
  const directory = mkdtempSync(join(tmpdir(), 'rete-group-impact-'))
  const path = join(directory, 'fleet.sqlite')
  const devices = Array.from({ length: deviceCount }, (_, index) => ({
    id: `pc${index + 1}`, site: index === 3 ? 'b' : 'a', name: 'Private device',
    generation: 1, fingerprint: (index + 1).toString(16).padStart(64, '0'),
  }))
  const readers = [
    ['a', 'Café', 'inventory:read'], ['a', 'Café', 'inventory:read'],
    ['a', 'Café', 'policy-evidence:read'], ['a', 'Café', 'report-watches:read'],
    ['a', 'Café', 'inventory:read', asOf], ['a', 'Café', 'report-watches:read', '2026-12-27T23:59:59.999Z'],
    ['b', 'Café', 'policy-evidence:read'], ['a', 'Prior', 'report-watches:read'],
    ['a', 'Planned', 'policy-evidence:read'],
  ].map(([siteId, group, permission, expiresAt = future], index) => ({
    id: `reader-${index}`, organizationId: 'org', siteId, permission, expiresAt,
    groupId: createHash('sha256').update(JSON.stringify([siteId, group])).digest('hex'),
    tokenSha256: (index + 1).toString(16).padStart(64, '0'),
  }))
  const registry = createRegistry({
    db: path, organization: { id: 'org', label: 'Organization' },
    sites: ['a', 'b'].map(id => ({ id, label: id })), members: [admin, viewer],
    devices, serviceReaders: readers,
  })
  const db = new DatabaseSync(path)
  t.after(() => {
    db.close()
    registry.close()
    rmSync(directory, { recursive: true, force: true })
  })
  const target = id => ({ id, editVersion: registry.detail(admin, id).device.editVersion })
  const assign = (id, group) => registry.assign(admin, { targets: [target(id)], changes: { group } })
  const read = (group, ...ids) => registry.groupImpact(admin, { targets: ids.map(target), group })
  const audit = () => db.prepare('SELECT * FROM group_impact_audit ORDER BY rowid').all().map(row => ({ ...row }))
  const snapshot = () => db.prepare(
    "SELECT name FROM sqlite_schema WHERE type = 'table' AND name <> 'group_impact_audit' ORDER BY name",
  ).all().map(({ name }) => [name, db.prepare(`SELECT * FROM "${name.replaceAll('"', '""')}"`).all()])
  return { registry, readers, db, target, assign, read, audit, snapshot }
}

test('group impact keeps the reader configuration captured at registry creation', t => {
  const { readers, assign, read } = fixture(t)
  assign('pc1', 'Prior')
  for (const reader of readers) reader.expiresAt = asOf
  readers.length = 0
  const page = read('Café', 'pc1')
  assert.deepEqual(page.items[0].before, { ...zero, watches: 1 })
  assert.deepEqual(page.after, { inventory: 2, policy: 1, watches: 1 })
})

test('group impact compares current settings by site and group in request order', t => {
  const { registry, target, assign, read, audit, snapshot } = fixture(t)
  assign('pc1', 'Café')
  assign('pc2', 'Prior')
  assign('pc4', 'Café')
  registry.reportWatch(admin, 'pc2', {
    action: 'start', operationId: 'a1234567-1234-4234-8234-123456789abc',
    revision: registry.reportWatch(admin, 'pc2').revision,
  })
  const beforeRead = snapshot()
  const after = { inventory: 2, policy: 1, watches: 1 }
  const page = { scopeRevision: registry.me(admin).scopeRevision, asOf, siteId: 'a', group: 'Café', after }
  assert.deepEqual(read(' Cafe\u0301 ', 'pc3', 'pc1', 'pc2'), {
    ...page,
    items: [
      { ...target('pc3'), before: zero, changed: true },
      { ...target('pc1'), before: after, changed: false },
      { ...target('pc2'), before: { ...zero, watches: 1 }, changed: true },
    ],
  })
  const otherSite = { ...zero, policy: 1 }
  assert.deepEqual(read('Café', 'pc4'), {
    ...page, siteId: 'b', after: otherSite,
    items: [{ ...target('pc4'), before: otherSite, changed: false }],
  })
  for (const [group, counts] of [[null, zero], ['Missing', zero], ['Planned', otherSite]]) {
    assert.deepEqual(read(group, 'pc1'), {
      ...page, group, after: counts, items: [{ ...target('pc1'), before: after, changed: true }],
    })
  }
  assert.deepEqual(read(null, 'pc3').items, [{ ...target('pc3'), before: zero, changed: false }])
  assert.deepEqual(snapshot(), beforeRead)
  assert.deepEqual(audit(), [
    ['a', 3, 2], ['b', 1, 0], ['a', 1, 1], ['a', 1, 1], ['a', 1, 1], ['a', 1, 0],
  ].map(([site_id, target_count, changed_count]) => ({
    actor_hash: actorHash(admin), site_id, recorded_at: asOf, target_count, changed_count,
  })))
})

test('group impact validates exact inputs and never returns a partial result', t => {
  const { registry, target, assign, db, audit } = fixture(t)
  const current = target('pc1')
  const body = { targets: [current], group: null }
  const run = input => registry.groupImpact(admin, input)
  for (const input of [
    null, [], {}, { targets: body.targets }, { ...body, extra: 1 },
    ...[undefined, '', ' ', 'x\n', '\ud800', 1, '😀'.repeat(65)].map(group => ({ ...body, group })),
    ...[null, [], [current, current], [{ ...current, extra: true }], [{ ...current, id: '/' }],
      [{ ...current, editVersion: current.editVersion + '\n' }],
      Array.from({ length: 101 }, (_, index) => ({ ...current, id: `id-${index}` })),
      [current, target('pc4')],
    ].map(targets => ({ ...body, targets })),
  ]) assert.throws(() => run(input), invalid)
  assert.throws(() => registry.groupImpact(null, body), { status: 401, code: 'unauthenticated' })
  assert.throws(() => registry.groupImpact({ ...viewer, role: 'admin' }, body), { status: 403, code: 'forbidden' })
  assert.throws(() => run({ ...body, targets: [current, { ...current, id: 'absent' }] }), missing)
  assign('pc1', 'Prior')
  const first = target('pc2')
  assert.throws(() => run({ ...body, targets: [first, current] }), stale)
  const changed = target('pc1')
  db.exec("UPDATE assignment SET binding = 'replacement-binding' WHERE id = 'pc1'")
  assert.throws(() => run({ ...body, targets: [first, changed] }), stale)
  const original = db.prepare("SELECT generation, fingerprint, active FROM installation WHERE id = 'pc1'").get()
  for (const [column, value] of [['generation', 2], ['fingerprint', 'obsolete'], ['active', 0]]) {
    const update = db.prepare(`UPDATE installation SET ${column} = ? WHERE id = 'pc1'`)
    update.run(value)
    try {
      assert.throws(() => run({ ...body, targets: [first, changed] }), missing)
    } finally {
      update.run(original[column])
    }
  }
  assert.deepEqual(audit(), [])
})

test('group impact accepts 100 distinct targets and 64 Unicode code points', t => {
  const { read, audit } = fixture(t, 101)
  const ids = Array.from({ length: 101 }, (_, index) => `pc${index + 1}`).filter(id => id !== 'pc4').reverse()
  const group = '😀'.repeat(64)
  const page = read(group, ...ids)
  assert.equal(page.group, group)
  assert.deepEqual(page.items.map(({ id }) => id), ids)
  assert.equal(audit()[0].target_count, 100)
})

test('group impact fails closed on ignored audit, insert error and commit failure', t => {
  const { read, db, audit, snapshot } = fixture(t)
  db.exec(`
    CREATE TABLE commit_parent (id INTEGER PRIMARY KEY);
    CREATE TABLE commit_child (
      id INTEGER REFERENCES commit_parent(id) DEFERRABLE INITIALLY DEFERRED
    );
  `)
  for (const action of [
    'SELECT RAISE(IGNORE);', "SELECT RAISE(ABORT, 'synthetic audit error');",
    'INSERT INTO commit_child VALUES (1);',
  ]) {
    db.exec(`CREATE TRIGGER block_impact_audit BEFORE INSERT ON group_impact_audit BEGIN ${action} END`)
    const beforeRead = snapshot()
    assert.throws(() => read('Café', 'pc1', 'pc2'))
    assert.deepEqual(audit(), [])
    assert.deepEqual(snapshot(), beforeRead)
    db.exec('DROP TRIGGER block_impact_audit')
  }
  assert.equal(read('Café', 'pc1').items.length, 1)
  assert.equal(audit().length, 1)
})
