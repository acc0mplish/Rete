import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { createRegistry } from './registry.mjs'
import { actorHash } from './registry/receipts.mjs'

const member = (id, sites, role = 'viewer') => ({ id, subject: id, issuer: 'fixture', label: id, role, sites })
const admin = member('manager', [], 'admin')
const viewer = member('reader', ['west'])
const remote = member('remote', ['east'])
const unassigned = member('unassigned', ['west'])
const noSites = member('no-sites', [])
const members = [admin, viewer, remote, unassigned, noSites]
const teams = [
  { id: 'z', label: '운영팀', memberIds: [viewer.id, remote.id, noSites.id] },
  { id: 'A', label: '지원팀', memberIds: [viewer.id] },
]
const device = (id, site = 'west', generation = 1) => ({
  id, site, generation, name: 'Synthetic device', fingerprint: id === 'pc-east' ? 'b'.repeat(64) : 'a'.repeat(64),
})
const devices = [device('pc-west'), device('pc-east', 'east', 2)]
const start = Date.parse('2026-01-01T00:00:00.000Z')
const hour = 3_600_000
const iso = offset => new Date(start + offset).toISOString()
const hex = /^[a-f0-9]{64}$/
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i
const stale = { status: 409, code: 'stale-team-book' }
const invalid = { status: 400, code: 'invalid-query' }

function fixture(t, memberTeams = teams) {
  t.mock.timers.enable({ apis: ['Date'], now: start })
  const directory = mkdtempSync(join(tmpdir(), 'rete-team-book-'))
  const db = join(directory, 'registry.sqlite')
  const inspect = new DatabaseSync(db)
  let registry
  t.after(() => {
    registry?.close()
    inspect.close()
    rmSync(directory, { recursive: true, force: true })
  })

  function open() {
    registry?.close()
    registry = undefined
    registry = createRegistry({
      db, devices, members, ...(memberTeams === null ? {} : { memberTeams }),
      organization: { id: 'org', label: 'Fixture organization' },
      sites: ['west', 'east'].map(id => ({ id, label: id })),
    })
  }

  open()
  return {
    open, inspect,
    time: offset => t.mock.timers.setTime(start + offset),
    me: actor => registry.me(actor),
    read: (actor = admin) => registry.teamBook(actor),
    readCoverage: (actor = admin) => registry.teamBook(actor, undefined, true),
    write: (body, actor = admin, includeCoverage) => registry.teamBook(actor, body, includeCoverage),
    share: (revision, teamId = 'A', id = 'pc-west') => ({
      action: 'share', revision, id, teamId, editVersion: registry.detail(admin, id).device.editVersion,
    }),
    assign: command => registry.assign(admin, command),
    audit: () => inspect.prepare(`
      SELECT organization_id, actor_hash, action, recorded_at, id, team_id, site_id,
             generation, expires_at, grant_id, returned_count
      FROM team_book_audit ORDER BY rowid
    `).all().map(row => ({ ...row })),
    fault(action, statement, timing = 'BEFORE') {
      inspect.exec(`CREATE TRIGGER fixture_audit_fault ${timing} INSERT ON team_book_audit
        WHEN NEW.action = '${action}' BEGIN ${statement}; END`)
    },
    clearFault: () => inspect.exec('DROP TRIGGER fixture_audit_fault'),
  }
}

function expectedRead(actor, count) {
  return {
    organization_id: 'org', actor_hash: actorHash(actor), action: 'read', recorded_at: iso(0),
    id: null, team_id: null, site_id: null, generation: null, expires_at: null,
    grant_id: null, returned_count: count,
  }
}

test('coverage is opt-in and restricted to administrator reads', t => {
  const f = fixture(t)
  const initial = f.read()
  assert.equal(Object.hasOwn(initial, 'coverage'), false)
  assert.equal(Object.hasOwn(f.read(viewer), 'coverage'), false)

  const before = f.audit()
  assert.throws(() => f.readCoverage({ ...viewer, role: 'admin' }), { status: 403, code: 'forbidden' })
  assert.throws(() => f.write(f.share(initial.revision), admin, true), { status: 400 })
  assert.deepEqual(f.audit(), before)
  assert.deepEqual(f.readCoverage(), {
    ...initial, coverage: { registered: 2, shared: 0, unshared: 2 },
  })
})

test('coverage counts devices across teams and reflects revocation and generation changes', t => {
  const f = fixture(t)
  const single = f.write(f.share(f.read().revision))
  const double = f.write(f.share(single.revision, 'z'))
  assert.equal(Object.hasOwn(double, 'coverage'), false)
  assert.deepEqual(f.readCoverage(), {
    ...double, coverage: { registered: 2, shared: 1, unshared: 1 },
  })
  assert.deepEqual(f.audit().at(-1), expectedRead(admin, 2))

  const revoke = page => f.write({ action: 'revoke', revision: page.revision, grantId: page.items[0].grantId })
  const remaining = revoke(double)
  assert.deepEqual(f.readCoverage().coverage, { registered: 2, shared: 1, unshared: 1 })
  const empty = revoke(remaining)
  assert.deepEqual(f.readCoverage().coverage, { registered: 2, shared: 0, unshared: 2 })

  f.write(f.share(empty.revision))
  assert.equal(f.inspect.prepare('UPDATE installation SET generation = generation + 1 WHERE id = ?')
    .run('pc-west').changes, 1)
  const changed = f.readCoverage()
  assert.deepEqual(changed.items, [])
  assert.deepEqual(changed.coverage, { registered: 1, shared: 0, unshared: 1 })
})

test('shares intersect current team membership and site access, with exact public fields', t => {
  const f = fixture(t)
  const initial = f.read()
  assert.match(initial.revision, hex)
  assert.deepEqual(initial, {
    scopeRevision: f.me(admin).scopeRevision, asOf: iso(0), revision: initial.revision,
    teams: [{ id: 'A', label: '지원팀' }, { id: 'z', label: '운영팀' }], items: [],
  })
  for (const actor of [admin, viewer, remote, noSites]) assert.equal(f.me(actor).teamBookSupported, true)
  assert.equal(Object.hasOwn(f.me(unassigned), 'teamBookSupported'), false)
  const a = f.write(f.share(initial.revision))
  const west = f.write(f.share(a.revision, 'z'))
  const full = f.write(f.share(west.revision, 'z', 'pc-east'))
  assert.equal(new Set([initial, a, west, full].map(page => page.revision)).size, 4)
  assert.match(full.revision, hex)
  const expected = [
    ['A', '지원팀', 'pc-west', 'west', 1],
    ['z', '운영팀', 'pc-west', 'west', 1],
    ['z', '운영팀', 'pc-east', 'east', 2],
  ].map(([teamId, teamLabel, id, siteId, generation]) => {
    const grantId = full.items.find(row => row.teamId === teamId && row.id === id)?.grantId
    assert.match(grantId, uuid)
    return { grantId, teamId, teamLabel, id, siteId, generation, expiresAt: iso(hour) }
  })
  const byGrant = rows => rows.toSorted((a, b) => a.grantId < b.grantId ? -1 : a.grantId > b.grantId ? 1 : 0)
  assert.equal(new Set(expected.map(row => row.grantId)).size, 3)
  assert.deepEqual(full, { ...initial, revision: full.revision, items: byGrant(expected) })
  for (const [actor, items] of [[viewer, expected.slice(0, 2)], [remote, expected.slice(2)],
    [noSites, []], [unassigned, []]]) {
    assert.deepEqual(f.read(actor), {
      scopeRevision: f.me(actor).scopeRevision, asOf: iso(0), revision: null, teams: [], items: byGrant(items),
    })
  }
  assert.deepEqual(f.audit().filter(row => row.action === 'read'), [
    expectedRead(admin, 0), expectedRead(viewer, 2), expectedRead(remote, 1),
    expectedRead(noSites, 0), expectedRead(unassigned, 0),
  ])
})

test('omits team book support without configured teams', t => {
  const disabled = fixture(t, null)
  assert.equal(Object.hasOwn(disabled.me(admin), 'teamBookSupported'), false)
  assert.equal(Object.hasOwn(disabled.me(viewer), 'teamBookSupported'), false)
})

test('an empty team catalog still enables team book for admins', t => {
  // An explicit empty catalog is configured even when no shares can be created.
  const empty = fixture(t, [])
  assert.equal(empty.me(admin).teamBookSupported, true)
  assert.equal(Object.hasOwn(empty.me(viewer), 'teamBookSupported'), false)
  assert.deepEqual(empty.read().teams, [])
})

test('rejects unauthorized, malformed, missing, duplicate and stale requests without auditing', t => {
  const f = fixture(t)
  const first = f.read()
  const command = f.share(first.revision)
  assert.throws(() => f.read(null), { status: 401, code: 'unauthenticated' })
  assert.throws(() => f.read({ ...admin, subject: 'unknown' }), { status: 403, code: 'no-membership' })
  assert.throws(() => f.write(command, { ...viewer, role: 'admin' }), { status: 403, code: 'forbidden' })
  for (const body of [null, [], {}, { ...command, extra: true }, { ...command, revision: 'A'.repeat(64) },
    { ...command, editVersion: command.editVersion + '\n' }, { ...command, teamId: '/' },
    { action: 'revoke', revision: first.revision, grantId: 'invalid' }]) {
    assert.throws(() => f.write(body), invalid)
  }
  assert.throws(() => f.write({ ...command, id: 'missing' }), { status: 404, code: 'not-found' })
  assert.throws(() => f.write({ ...command, teamId: 'missing' }), stale)
  assert.throws(() => f.write({ ...command, editVersion: '0'.repeat(64) }), stale)
  const shared = f.write(command)
  assert.throws(() => f.write(command), stale)
  assert.throws(() => f.write({ ...command, revision: shared.revision }), stale)
  assert.deepEqual(f.audit().map(row => row.action), ['read', 'share'])
})

test('revoke and restart invalidate old commands, while audit rows persist', t => {
  const f = fixture(t)
  const initial = f.read()
  const command = f.share(initial.revision)
  const shared = f.write(command)
  const [item] = shared.items
  const revoke = { action: 'revoke', revision: shared.revision, grantId: item.grantId }
  const revoked = f.write(revoke)
  assert.deepEqual(revoked.items, [])
  assert.notEqual(revoked.revision, initial.revision)
  assert.throws(() => f.write(command), stale)
  assert.throws(() => f.write(revoke), stale)
  assert.throws(() => f.write({ ...revoke, revision: revoked.revision }), stale)
  const reshared = f.write({ ...command, revision: revoked.revision })
  assert.notEqual(reshared.items[0].grantId, item.grantId)
  const persisted = f.audit()
  assert.deepEqual(persisted.slice(1, 3).map(({ returned_count, ...row }) => row),
    ['share', 'revoke'].map(action => ({
      organization_id: 'org', actor_hash: actorHash(admin), action, recorded_at: iso(0),
      id: item.id, team_id: item.teamId, site_id: item.siteId, generation: item.generation,
      expires_at: item.expiresAt, grant_id: item.grantId,
    })))
  f.open()
  assert.deepEqual(f.audit(), persisted)
  const restarted = f.read()
  assert.deepEqual(restarted.items, [])
  assert.notEqual(restarted.revision, initial.revision)
  assert.notEqual(restarted.revision, reshared.revision)
  assert.throws(() => f.write(f.share(reshared.revision)), stale)
})

test('expiry changes revision at the boundary, even when the first expired operation fails', t => {
  const f = fixture(t)
  const shared = f.write(f.share(f.read().revision))
  const duplicate = f.share(shared.revision)
  f.time(hour - 1)
  assert.deepEqual(f.read().items, shared.items)
  assert.throws(() => f.write(duplicate), stale)
  f.time(hour)
  assert.throws(() => f.write(duplicate), stale)
  f.time(hour - 1)
  const expired = f.read()
  assert.deepEqual(expired.items, [])
  assert.notEqual(expired.revision, shared.revision)
  assert.throws(() => f.write({ action: 'revoke', revision: expired.revision, grantId: shared.items[0].grantId }), stale)
  assert.equal(f.write(f.share(expired.revision)).items.length, 1)
})

test('the monotonic deadline expires shares even when wall time stands still', t => {
  let elapsed = 0
  t.mock.method(performance, 'now', () => elapsed)
  const f = fixture(t)
  const shared = f.write(f.share(f.read().revision))
  elapsed = hour - 1
  assert.deepEqual(f.read().items, shared.items)
  elapsed = hour
  const expired = f.read()
  assert.equal(expired.asOf, shared.asOf)
  assert.deepEqual(expired.items, [])
  assert.notEqual(expired.revision, shared.revision)
})

test('observed wall clock reversal invalidates a share before its wall deadline', t => {
  const f = fixture(t)
  f.time(100)
  const shared = f.write(f.share(f.read().revision))
  f.time(200)
  assert.deepEqual(f.read().items, shared.items)
  f.time(150)
  const reversed = f.read()
  assert.deepEqual(reversed.items, [])
  assert.notEqual(reversed.revision, shared.revision)
  f.time(200)
  assert.deepEqual(f.read().items, [])
})

test('assignment edits invalidate a share and both its book revision and edit version', t => {
  const f = fixture(t)
  const original = f.share(f.read().revision)
  const shared = f.write(original)
  const visible = f.read(viewer).items
  assert.equal(visible.length, 1)
  const move = { targets: [{ id: original.id, editVersion: original.editVersion }], changes: { group: 'Fixture group' } }
  f.inspect.exec(`
    CREATE TRIGGER restore_assignment_version AFTER UPDATE OF "group" ON assignment
    WHEN NEW.id = 'pc-west'
    BEGIN UPDATE assignment SET version = OLD.version WHERE id = NEW.id; END;
  `)
  assert.throws(() => f.assign(move), error => error instanceof Error && error.status === undefined)
  assert.deepEqual(f.read(viewer).items, visible)
  f.inspect.exec('DROP TRIGGER restore_assignment_version')
  assert.deepEqual(f.assign(move), { updated: 1 })
  assert.deepEqual(f.read(viewer).items, [])
  const changed = f.read()
  assert.deepEqual(changed.items, [])
  assert.notEqual(changed.revision, shared.revision)
  assert.throws(() => f.write(f.share(shared.revision)), stale)
  assert.throws(() => f.write({ ...original, revision: changed.revision }), stale)
  assert.equal(f.write(f.share(changed.revision)).items.length, 1)
})

test('a fingerprint mismatch invalidates an observed grant permanently', t => {
  const f = fixture(t)
  const shared = f.write(f.share(f.read().revision))
  const update = f.inspect.prepare('UPDATE installation SET fingerprint = ? WHERE id = ?')
  assert.equal(update.run('c'.repeat(64), 'pc-west').changes, 1)
  const invalidated = f.read()
  assert.deepEqual(invalidated.items, [])
  assert.notEqual(invalidated.revision, shared.revision)
  assert.equal(update.run(devices[0].fingerprint, devices[0].id).changes, 1)
  assert.deepEqual(f.read(), invalidated)
  assert.throws(() => f.write(f.share(shared.revision)), stale)
})

test('caps the active book at 100 shares and frees capacity after revoke', t => {
  const catalog = Array.from({ length: 100 }, (_, index) => ({
    id: `team-${index}`, label: `Fixture team ${index}`, memberIds: [],
  }))
  const f = fixture(t, catalog)
  let page = f.read()
  for (const { id } of catalog) page = f.write(f.share(page.revision, id))
  assert.equal(page.items.length, 100)
  const overflow = f.share(page.revision, catalog[0].id, 'pc-east')
  assert.throws(() => f.write(overflow), stale)
  const revoked = f.write({ action: 'revoke', revision: page.revision, grantId: page.items[0].grantId })
  assert.equal(revoked.items.length, 99)
  assert.throws(() => f.write(overflow), stale)
  assert.equal(f.write({ ...overflow, revision: revoked.revision }).items.length, 100)
})

test('read, share and revoke fail closed on audit failure and roll back attempted mutations', t => {
  const f = fixture(t)
  const initial = f.read()
  const command = f.share(initial.revision)
  f.fault('share', "SELECT RAISE(ABORT, 'fixture audit failure')")
  assert.throws(() => f.write(command), /fixture audit failure/)
  assert.deepEqual(f.audit(), [expectedRead(admin, 0)])
  f.clearFault()
  assert.deepEqual(f.read(), initial)

  const shared = f.write(command)
  const revoke = { action: 'revoke', revision: shared.revision, grantId: shared.items[0].grantId }
  const persisted = f.audit()
  f.fault('revoke', 'SELECT RAISE(IGNORE)')
  assert.throws(() => f.write(revoke), /audit insertion failed/)
  assert.deepEqual(f.audit(), persisted)
  f.clearFault()
  assert.deepEqual(f.read(), shared)

  const beforeRead = f.audit()
  f.fault('read', "SELECT RAISE(ABORT, 'fixture audit failure')")
  assert.throws(() => f.read(viewer), /fixture audit failure/)
  assert.throws(() => f.readCoverage(), /fixture audit failure/)
  f.time(hour)
  assert.throws(() => f.read(), /fixture audit failure/)
  assert.deepEqual(f.audit(), beforeRead)
  f.clearFault()
  f.time(hour - 1)
  const expired = f.read()
  assert.deepEqual(expired.items, [])
  assert.notEqual(expired.revision, shared.revision)
  assert.throws(() => f.write(revoke), stale)
})

const auditFaults = {
  deleted: 'DELETE FROM team_book_audit WHERE rowid = NEW.rowid',
  changed: "UPDATE team_book_audit SET actor_hash = 'changed' WHERE rowid = NEW.rowid",
  additional: `INSERT INTO team_book_audit (rowid, organization_id, actor_hash, action, recorded_at)
    VALUES (-1, NEW.organization_id, NEW.actor_hash, NEW.action, NEW.recorded_at)`,
}

for (const [fault, statement] of Object.entries(auditFaults)) {
  test(`team book rolls back when the audit row is ${fault}`, t => {
    const f = fixture(t)
    const initial = f.read()
    const share = f.share(initial.revision)

    function rejectAudited(action, ...requests) {
      const before = f.audit()
      f.fault(action, statement, 'AFTER')
      for (const request of requests) {
        assert.throws(request, /team book audit insertion failed/)
        assert.deepEqual(f.audit(), before)
      }
      f.clearFault()
    }

    rejectAudited('share', () => f.write(share))
    assert.deepEqual(f.read(), initial)
    assert.deepEqual(f.read(viewer).items, [])

    const shared = f.write(share)
    assert.equal(shared.items.length, 1)
    const revoke = { action: 'revoke', revision: shared.revision, grantId: shared.items[0].grantId }

    rejectAudited('read', () => f.read(viewer), () => f.readCoverage())
    assert.deepEqual(f.read(viewer).items, shared.items)
    assert.deepEqual(f.readCoverage(), {
      ...shared, coverage: { registered: 2, shared: 1, unshared: 1 },
    })

    rejectAudited('revoke', () => f.write(revoke))
    assert.deepEqual(f.read(), shared)
    assert.deepEqual(f.read(viewer).items, shared.items)
    assert.deepEqual(f.write(revoke).items, [])
    assert.deepEqual(f.read(viewer).items, [])
  })
}
