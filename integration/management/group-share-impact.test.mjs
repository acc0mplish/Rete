import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { createRegistry } from './registry.mjs'
import { actorHash } from './registry/receipts.mjs'

const admin = { id: 'admin', issuer: 'fixture', subject: 'admin', role: 'admin', label: 'Admin', sites: [] }
const viewer = { ...admin, id: 'viewer', subject: 'viewer', role: 'viewer', sites: ['west'] }
const start = Date.parse('2026-01-01T00:00:00.000Z')
const hour = 3_600_000
const iso = offset => new Date(start + offset).toISOString()
const zero = { inventory: 0, policy: 0, watches: 0 }
const staleBook = { status: 409, code: 'stale-team-book' }
const devices = ['pc-one', 'pc-two', 'pc-three', 'pc-east'].map((id, index) => ({
  id, site: index === 3 ? 'east' : 'west', name: 'Synthetic device', generation: 1,
  fingerprint: String(index + 1).repeat(64),
}))

function fixture(t, teamCount = 2) {
  t.mock.timers.enable({ apis: ['Date'], now: start })
  let elapsed = 0
  t.mock.method(performance, 'now', () => elapsed)
  const directory = mkdtempSync(join(tmpdir(), 'rete-group-share-impact-'))
  const path = join(directory, 'registry.sqlite')
  const db = new DatabaseSync(path)
  let registry
  t.after(() => {
    registry?.close()
    db.close()
    rmSync(directory, { recursive: true, force: true })
  })
  function open() {
    registry?.close()
    registry = undefined
    registry = createRegistry({
      db: path, devices, members: [admin, viewer],
      organization: { id: 'org', label: 'Synthetic organization' },
      sites: ['west', 'east'].map(id => ({ id, label: id })),
      memberTeams: Array.from({ length: teamCount }, (_, index) => ({
        id: `team-${index}`, label: `Synthetic team ${index}`, memberIds: [viewer.id],
      })),
      serviceReaders: [{
        id: 'reader-one', organizationId: 'org', siteId: 'west', permission: 'inventory:read',
        groupId: createHash('sha256').update(JSON.stringify(['west', 'Next'])).digest('hex'),
        tokenSha256: 'f'.repeat(64), expiresAt: iso(hour),
      }],
    })
  }
  open()

  const target = id => ({ id, editVersion: registry.detail(admin, id).device.editVersion })
  const impact = (ids, group = 'Next', include = true, actor = admin) =>
    registry.groupImpact(actor, { targets: ids.map(target), group }, include)
  const readBook = () => registry.teamBook(admin)
  const shareCommand = (revision, id = 'pc-one', teamId = 'team-0') =>
    ({ action: 'share', revision, ...target(id), teamId })
  const writeBook = body => registry.teamBook(admin, body)
  const share = (id, teamId) => writeBook(shareCommand(readBook().revision, id, teamId))
  const rows = table => db.prepare(`SELECT * FROM "${table}" ORDER BY rowid`).all().map(row => ({ ...row }))
  return {
    open, db, target, impact, readBook, shareCommand, writeBook, share, rows,
    time: offset => t.mock.timers.setTime(start + offset),
    monotonic: offset => { elapsed = offset },
    scopeRevision: () => registry.me(admin).scopeRevision,
    rawImpact: (targets, actor = admin) => registry.groupImpact(actor, { targets, group: 'Next' }, true),
    defaultImpact: ids => registry.groupImpact(admin, { targets: ids.map(target), group: 'Next' }),
    assign: (id, changes) => registry.assign(admin, { targets: [target(id)], changes }),
    snapshot: () => db.prepare("SELECT name FROM sqlite_schema WHERE type = 'table' ORDER BY name")
      .all().map(({ name }) => [name, rows(name)]),
  }
}

test('opt-in gives exact single and mixed results and writes only the two preview audits', t => {
  const f = fixture(t)
  f.assign('pc-two', { group: 'Next' })
  f.share('pc-one')
  f.share('pc-one', 'team-1')
  f.share('pc-two')
  const book = f.share('pc-east')
  const ids = ['pc-three', 'pc-two', 'pc-one']
  const after = { ...zero, inventory: 1 }
  const base = { scopeRevision: f.scopeRevision(), asOf: iso(0), siteId: 'west', group: 'Next', after }
  const items = [
    { ...f.target('pc-three'), before: zero, changed: true },
    { ...f.target('pc-two'), before: after, changed: false },
    { ...f.target('pc-one'), before: zero, changed: true },
  ]
  const previewTables = new Set(['group_impact_audit', 'group_share_impact_audit'])
  const before = f.snapshot().filter(([name]) => !previewTables.has(name))
  assert.deepEqual(f.impact(['pc-one']), { ...base, items: [{ ...items[2], teamShares: 2 }] })
  assert.deepEqual(f.impact(ids), {
    ...base, items: items.map((item, index) => ({ ...item, teamShares: [0, 1, 2][index] })),
  })
  assert.deepEqual(f.defaultImpact(ids), { ...base, items })
  assert.deepEqual(f.impact(ids, 'Next', false), { ...base, items })
  assert.deepEqual(f.snapshot().filter(([name]) => !previewTables.has(name)), before)
  const auditBase = { actor_hash: actorHash(admin), site_id: 'west', recorded_at: iso(0) }
  assert.deepEqual(f.rows('group_impact_audit'), [
    { ...auditBase, target_count: 1, changed_count: 1 },
    ...Array.from({ length: 3 }, () => ({ ...auditBase, target_count: 3, changed_count: 2 })),
  ])
  assert.deepEqual(f.rows('group_share_impact_audit'), [
    { ...auditBase, target_count: 1, share_count: 2, affected_count: 2 },
    { ...auditBase, target_count: 3, share_count: 3, affected_count: 2 },
  ])
  assert.deepEqual(f.readBook(), book)
})

test('opt-in keeps existing authorization and all-target validation ahead of audit', t => {
  const f = fixture(t)
  f.share('pc-one')
  const first = f.target('pc-one')
  const previous = f.target('pc-two')
  f.assign('pc-two', { group: 'Prior' })
  const before = f.snapshot()
  for (const [targets, actor, status, code] of [
    [[first], null, 401, 'unauthenticated'],
    [[first], { ...viewer, role: 'admin' }, 403, 'forbidden'],
    [[first, f.target('pc-east')], admin, 400, 'invalid-assignment'],
    [[first, { ...previous, id: 'absent' }], admin, 404, 'not-found'],
    [[first, previous], admin, 409, 'stale-assignment'],
  ]) assert.throws(() => f.rawImpact(targets, actor), { status, code })
  assert.deepEqual(f.snapshot(), before)
})

test('opt-in counts all 100 active shares across targets', t => {
  const f = fixture(t, 100)
  let book = f.readBook()
  for (const [index, { id }] of book.teams.entries()) {
    book = f.writeBook(f.shareCommand(book.revision, index < 99 ? 'pc-one' : 'pc-two', id))
  }
  assert.deepEqual(f.impact(['pc-two', 'pc-one']).items.map(row => row.teamShares), [1, 99])
  assert.equal(f.rows('group_share_impact_audit')[0].share_count, 100)
})

test('wall expiry at the boundary shares the preview timestamp with service reader expiry', t => {
  const f = fixture(t)
  f.share('pc-one')
  f.time(hour - 1)
  const before = f.impact(['pc-one'])
  assert.equal(before.asOf, iso(hour - 1))
  assert.equal(before.after.inventory, 1)
  assert.equal(before.items[0].teamShares, 1)
  f.time(hour)
  const expired = f.impact(['pc-one'])
  assert.equal(expired.asOf, iso(hour))
  assert.deepEqual(expired.after, zero)
  assert.equal(expired.items[0].teamShares, 0)
})

test('revoke, non-group assignment and restart each remove shares from the preview', t => {
  const f = fixture(t)
  const first = f.share('pc-one')
  const shared = f.share('pc-two')
  const revoke = { action: 'revoke', revision: shared.revision, grantId: first.items[0].grantId }
  f.writeBook(revoke)
  const counts = () => f.impact(['pc-one', 'pc-two']).items.map(row => row.teamShares)
  assert.deepEqual(counts(), [0, 1])
  f.assign('pc-two', { alias: 'Synthetic alias' })
  assert.deepEqual(counts(), [0, 0])
  const reshared = f.share('pc-two')
  assert.deepEqual(counts(), [0, 1])
  const durable = f.rows('group_share_impact_audit')
  f.open()
  assert.deepEqual(f.rows('group_share_impact_audit'), durable)
  assert.deepEqual(counts(), [0, 0])
  assert.throws(() => f.writeBook(f.shareCommand(reshared.revision)), staleBook)
})

for (const [name, observe, restore] of [
  ['wall expiry', f => f.time(hour), f => f.time(hour - 1)],
  ['monotonic expiry', f => f.monotonic(hour), f => f.monotonic(hour - 1)],
  ['wall clock reversal', f => f.time(-1), f => f.time(0)],
  ['binding mismatch',
    f => f.db.exec("UPDATE installation SET fingerprint = 'synthetic-replacement' WHERE id = 'pc-two'"),
    f => f.db.prepare("UPDATE installation SET fingerprint = ? WHERE id = 'pc-two'").run(devices[1].fingerprint)],
]) {
  test(`audit rollback preserves observed ${name} and rejects the old revision`, t => {
    const f = fixture(t)
    const shared = f.share('pc-two')
    // Keep the preview target valid even when another grant's binding is invalidated.
    const targets = [f.target('pc-one')]
    assert.equal(f.impact(['pc-two']).items[0].teamShares, 1)
    observe(f)
    const commitFault = name === 'monotonic expiry'
    f.db.exec(`
      CREATE TABLE fixture_parent (id INTEGER PRIMARY KEY);
      CREATE TABLE fixture_child (id INTEGER REFERENCES fixture_parent(id) DEFERRABLE INITIALLY DEFERRED);
    `)
    const action = commitFault ? 'INSERT INTO fixture_child VALUES (1);' : 'SELECT RAISE(IGNORE);'
    f.db.exec(`
      CREATE TRIGGER reject_share_impact BEFORE INSERT ON group_share_impact_audit
      BEGIN ${action} END
    `)
    const before = f.snapshot()
    assert.throws(() => f.rawImpact(targets),
      commitFault ? /FOREIGN KEY constraint failed/ : { status: 503, code: 'unavailable' })
    assert.deepEqual(f.snapshot(), before)
    f.db.exec('DROP TRIGGER reject_share_impact')
    restore(f)
    assert.throws(() => f.writeBook(f.shareCommand(shared.revision)), staleBook)
    assert.equal(f.impact(['pc-two']).items[0].teamShares, 0)
    assert.deepEqual(f.readBook().items, [])
  })
}

test('both audits roll back on insert and deferred commit failure without invalidating a live grant', t => {
  const f = fixture(t)
  const shared = f.share('pc-one')
  f.db.exec(`
    CREATE TABLE fixture_parent (id INTEGER PRIMARY KEY);
    CREATE TABLE fixture_child (id INTEGER REFERENCES fixture_parent(id) DEFERRABLE INITIALLY DEFERRED);
  `)
  for (const [table, statement] of [
    ['group_impact_audit', "SELECT RAISE(ABORT, 'synthetic audit failure');"],
    ['group_share_impact_audit', "SELECT RAISE(ABORT, 'synthetic audit failure');"],
    ['group_share_impact_audit', 'INSERT INTO fixture_child VALUES (1);'],
  ]) {
    f.db.exec(`CREATE TRIGGER fixture_fault AFTER INSERT ON ${table} BEGIN ${statement} END`)
    const before = f.snapshot()
    assert.throws(() => f.impact(['pc-one']))
    assert.deepEqual(f.snapshot(), before)
    f.db.exec('DROP TRIGGER fixture_fault')
    assert.deepEqual(f.readBook(), shared)
  }
  assert.equal(f.impact(['pc-one']).items[0].teamShares, 1)
  assert.equal(f.rows('group_impact_audit').length, 1)
  assert.equal(f.rows('group_share_impact_audit').length, 1)
})
