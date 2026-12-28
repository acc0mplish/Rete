import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { createRegistry } from './registry.mjs'
import { actorHash } from './registry/receipts.mjs'

const member = (id, role) => ({ id, role, subject: id, issuer: 'fixture', label: id, sites: ['west'] })
const admin = member('manager', 'admin')
const otherAdmin = member('other-manager', 'admin')
const viewer = member('reader', 'viewer')
const members = [admin, otherAdmin, viewer]
const teams = ['Alpha', 'Beta'].map(id => ({ id, label: `Synthetic team ${id}`, memberIds: [viewer.id] }))
const devices = ['west', 'east'].map((site, index) => ({
  id: `pc-${site}`, site, generation: index + 1, name: 'Synthetic device',
  fingerprint: String(index).repeat(64),
}))
const start = Date.parse('2026-01-01T00:00:00.000Z')
const hour = 3_600_000
const ttl = 300_000
const iso = offset => new Date(start + offset).toISOString()
const expired = { status: 400, code: 'cursor-expired' }
const unavailable = { status: 503, code: 'unavailable' }

function fixture(t) {
  t.mock.timers.enable({ apis: ['Date'], now: start })
  const directory = mkdtempSync(join(tmpdir(), 'rete-team-book-audit-'))
  const db = join(directory, 'registry.sqlite')
  const inspect = new DatabaseSync(db)
  let registry
  t.after(() => {
    registry?.close()
    inspect.close()
    rmSync(directory, { recursive: true, force: true })
  })

  function open({ sites = ['west', 'east'], assets = devices, catalog = teams } = {}) {
    registry?.close()
    registry = undefined
    registry = createRegistry({
      db, devices: assets, members, ...(catalog === null ? {} : { memberTeams: catalog }),
      organization: { id: 'org', label: 'Synthetic organization' },
      sites: sites.map(id => ({ id, label: id })),
    })
  }

  open()
  return {
    open, inspect,
    time: offset => t.mock.timers.setTime(start + offset),
    me: (actor = admin) => registry.me(actor),
    book: () => registry.teamBook(admin),
    query: (params = {}, actor = admin) => registry.teamBookAudit(actor, new URLSearchParams(params)),
    share({ teamId = 'Alpha', id = 'pc-west', actor = admin } = {}) {
      const { revision } = registry.teamBook(actor)
      const { editVersion } = registry.detail(actor, id).device
      const page = registry.teamBook(actor, { action: 'share', revision, id, teamId, editVersion })
      const { grantId, siteId, generation, expiresAt } = page.items.find(row => row.id === id && row.teamId === teamId)
      assert.match(grantId, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i)
      return { id, teamId, siteId, generation, expiresAt, grantId }
    },
    revoke(grantId, actor = admin) {
      const { revision } = registry.teamBook(actor)
      registry.teamBook(actor, { action: 'revoke', revision, grantId })
    },
    reassign(id) {
      const { editVersion } = registry.detail(admin, id).device
      registry.assign(admin, { targets: [{ id, editVersion }], changes: { group: 'Synthetic group' } })
    },
    access: () => inspect.prepare(`
      SELECT organization_id, actor_hash, recorded_at, returned_count FROM team_book_audit_access ORDER BY rowid
    `).all().map(row => ({ ...row })),
  }
}

function event(grant, action, offset, actor = 'self') {
  return { ...grant, action, recordedAt: iso(offset), actor }
}

function page(f, items, { device = null, team = null, action = null, generation, site, grant } = {}, actor = admin) {
  return {
    scopeRevision: f.me(actor).scopeRevision, device, team, action,
    ...(generation === undefined ? {} : { generation: Number(generation) }),
    ...(site === undefined ? {} : { site }),
    ...(grant === undefined ? {} : { grant }),
    total: items.length, items, nextCursor: null,
  }
}

function grantQuery({ id, teamId, siteId, generation, grantId }) {
  return { device: id, team: teamId, site: siteId, generation: String(generation), grant: grantId }
}

test('selects one share and its direct revoke across repeated shares and device generations', t => {
  const f = fixture(t)
  const first = f.share()
  f.time(1)
  f.revoke(first.grantId, otherAdmin)
  f.time(2)
  const second = f.share()
  f.time(3)
  f.revoke(second.grantId)
  const replacement = { ...devices[0], generation: 3, fingerprint: '2'.repeat(64) }
  f.open({ assets: [replacement, devices[1]] })
  f.time(4)
  const current = f.share()

  const selected = grantQuery(first)
  assert.deepEqual(f.query(selected, otherAdmin), page(f, [
    event(first, 'revoke', 1), event(first, 'share', 0, 'admin'),
  ], selected, otherAdmin))
  const repeated = grantQuery(second)
  assert.deepEqual(f.query(repeated), page(f, [event(second, 'revoke', 3), event(second, 'share', 2)], repeated))
  const shareOnly = grantQuery(current)
  assert.deepEqual(f.query(shareOnly), page(f, [event(current, 'share', 4)], shareOnly))
  for (const change of [
    { device: 'pc-east' }, { team: 'Beta' }, { site: 'east' },
    { generation: shareOnly.generation }, { grant: '00000000-0000-4000-8000-000000000000' },
  ]) {
    const mismatched = { ...selected, ...change }
    assert.deepEqual(f.query(mismatched), page(f, [], mismatched))
  }
  const { device, team, generation, site } = selected
  const ordinary = { device, team, generation, site }
  assert.deepEqual(f.query(ordinary), page(f, [
    event(second, 'revoke', 3), event(second, 'share', 2),
    event(first, 'revoke', 1, 'admin'), event(first, 'share', 0),
  ], ordinary))
  assert.deepEqual(f.access(), [
    [otherAdmin, 2], [admin, 2], [admin, 1], [admin, 0], [admin, 0], [admin, 0], [admin, 0], [admin, 0], [admin, 4],
  ].map(([actor, count]) => ({
    organization_id: 'org', actor_hash: actorHash(actor), recorded_at: iso(4), returned_count: count,
  })))
})

test('grant lookup requires administrator access and exactly one complete binding', t => {
  const f = fixture(t)
  const selected = grantQuery(f.share())
  assert.throws(() => f.query(selected, viewer), { status: 403, code: 'forbidden' })
  for (const key of ['device', 'team', 'generation', 'site']) {
    const missing = new URLSearchParams(selected)
    missing.delete(key)
    assert.throws(() => f.query(missing), { status: 400, code: 'invalid-query' }, key)
  }
  for (const extra of [
    'action=share', 'cursor=bad', 'grant=', 'grant=bad', 'device=pc-west',
    'team=Alpha', 'generation=1', 'site=west',
  ]) {
    const query = new URLSearchParams(selected)
    for (const [key, value] of new URLSearchParams(extra)) query.append(key, value)
    assert.throws(() => f.query(query), { status: 400, code: 'invalid-query' }, extra)
  }
  for (const grant of ['', 'bad']) {
    assert.throws(() => f.query({ ...selected, grant }), { status: 400, code: 'invalid-query' }, grant)
  }
  assert.deepEqual(f.access(), [])
})

test('returns exact historical fields, exact intersecting filters, and principal-relative actors', t => {
  const f = fixture(t)
  const west = f.share()
  assert.equal(west.expiresAt, iso(hour))
  f.time(10)
  f.revoke(west.grantId, otherAdmin)
  const westBeta = f.share({ teamId: 'Beta' })
  // Expire active grants via a clock reversal, then insert a later row with an earlier timestamp.
  f.time(5)
  const east = f.share({ id: 'pc-east' })
  assert.deepEqual(f.query(), page(f, [
    event(east, 'share', 5), event(westBeta, 'share', 10),
    event(west, 'revoke', 10, 'admin'), event(west, 'share', 0),
  ]))
  const filters = { device: 'pc-west', team: 'Alpha', action: 'revoke' }
  assert.deepEqual(f.query(filters, otherAdmin), page(f, [event(west, 'revoke', 10)], filters, otherAdmin))
  assert.deepEqual(f.query({ ...filters, action: 'share' }, otherAdmin),
    page(f, [event(west, 'share', 0, 'admin')], { ...filters, action: 'share' }, otherAdmin))
  for (const filter of [{ device: 'pc-wes' }, { team: 'alpha' }, { device: 'pc-east', team: 'Beta' }]) {
    assert.deepEqual(f.query(filter), page(f, [], filter))
  }
  assert.deepEqual(f.access(), [
    [admin, 4], [otherAdmin, 1], [otherAdmin, 1], [admin, 0], [admin, 0], [admin, 0],
  ].map(([actor, count]) => ({
    organization_id: 'org', actor_hash: actorHash(actor), recorded_at: iso(5), returned_count: count,
  })))
})

test('requires current human administrator membership and rejects invalid query parameters', t => {
  const f = fixture(t)
  assert.throws(() => f.query({}, null), { status: 401, code: 'unauthenticated' })
  assert.throws(() => f.query({}, { ...admin, subject: 'unknown' }), { status: 403, code: 'no-membership' })
  assert.throws(() => f.query({}, { ...viewer, role: 'admin' }), { status: 403, code: 'forbidden' })
  for (const query of [
    'device=', 'team=', 'action=', 'cursor=', 'siteId=west', 'site=missing', 'action=read', 'action=SHARE',
    'device=pc%2Fwest', 'team=Alpha%0A', 'device=pc-west&device=pc-west',
    'team=Alpha&team=Alpha', 'action=share&action=revoke', 'cursor=a&cursor=b',
  ]) {
    assert.throws(() => f.query(query), { status: 400, code: 'invalid-query' }, query)
  }
  const generationQuery = { device: 'pc-west', generation: '1' }
  assert.throws(() => f.query(generationQuery, null), { status: 401, code: 'unauthenticated' })
  assert.throws(() => f.query(generationQuery, { ...admin, subject: 'unknown' }), { status: 403, code: 'no-membership' })
  assert.throws(() => f.query(generationQuery, { ...viewer, role: 'admin' }), { status: 403, code: 'forbidden' })
  for (const query of ['generation=1', 'device=&generation=1', 'device=pc-west&generation=1&generation=1']) {
    assert.throws(() => f.query(query), { status: 400, code: 'invalid-query' }, query)
  }
  for (const generation of ['', '0', '01', '+1', '-1', '1.0', '1e0', '0x1', ' 1', '1 ', '1\n', '１',
    '9007199254740992']) {
    assert.throws(() => f.query({ ...generationQuery, generation }), { status: 400, code: 'invalid-query' },
      JSON.stringify(generation))
  }
  assert.deepEqual(f.access(), [])
})

test('history persists across restart and catalog loss, with current organization and site scope', t => {
  const f = fixture(t)
  const west = f.share()
  const east = f.share({ id: 'pc-east' })
  f.time(1)
  f.reassign(west.id)
  assert.deepEqual(f.book().items.map(row => row.grantId), [east.grantId])
  f.time(hour)
  assert.deepEqual(f.book().items, [])
  f.time(hour + 1)
  const pendingAtRestart = f.share({ teamId: 'Beta' })
  const revoked = f.share()
  f.time(hour + 2)
  f.revoke(revoked.grantId, otherAdmin)
  // The registry pins its database to one organization. Seed a foreign audit row
  // with a colliding grant ID to exercise both result and counterpart isolation.
  assert.equal(f.inspect.prepare(`
    INSERT INTO team_book_audit
    SELECT 'other-org', actor_hash, action, recorded_at, id, team_id, site_id,
           generation, expires_at, grant_id, returned_count
    FROM team_book_audit WHERE organization_id = 'org' AND action = 'share' AND grant_id = ?
  `).run(west.grantId).changes, 1)

  const replacement = { ...devices[0], generation: 3, fingerprint: '2'.repeat(64) }
  f.open({ sites: ['west'], assets: [replacement], catalog: null })
  assert.equal(Object.hasOwn(f.me(), 'teamBookSupported'), false)
  assert.deepEqual(f.book().items, [])
  const westHistory = [event(revoked, 'revoke', hour + 2, 'admin'), event(revoked, 'share', hour + 1),
    event(west, 'share', 0)]
  assert.deepEqual(f.query(), page(f, [
    ...westHistory.slice(0, 2), event(pendingAtRestart, 'share', hour + 1), westHistory.at(-1),
  ]))
  const filters = { device: west.id, team: west.teamId }
  assert.deepEqual(f.query(filters), page(f, westHistory, filters))
  const past = { ...filters, generation: '1' }
  assert.deepEqual(f.query(past), page(f, westHistory, past))
  const selected = grantQuery(west)
  assert.deepEqual(f.query(selected), page(f, [event(west, 'share', 0)], selected))
  const hiddenSite = { device: east.id, generation: '2' }
  assert.deepEqual(f.query(hiddenSite), page(f, [], hiddenSite))

  f.open({ sites: ['west'], assets: [], catalog: null })
  f.inspect.prepare('DELETE FROM installation WHERE id = ?').run(west.id)
  assert.deepEqual(f.query(filters), page(f, westHistory, filters))
  assert.deepEqual(f.query(past), page(f, westHistory, past))
})

function shareHistory(f, count) {
  const grants = []
  for (let offset = 0; offset < count; offset++) {
    f.time(offset)
    const grant = f.share()
    f.revoke(grant.grantId)
    grants.unshift(event(grant, 'share', offset))
  }
  return grants
}

test('paginates a single generation after intersecting device, team, action and site', t => {
  const f = fixture(t)
  const old = f.share()
  f.revoke(old.grantId, otherAdmin)
  const generation = String(Number.MAX_SAFE_INTEGER)
  const replacement = { ...devices[0], generation: Number.MAX_SAFE_INTEGER, fingerprint: '2'.repeat(64) }
  const east = { ...devices[1], generation: Number.MAX_SAFE_INTEGER, fingerprint: '3'.repeat(64) }
  f.open({ assets: [replacement, east] })
  const expected = shareHistory(f, 21)
  const currentBeta = f.share({ teamId: 'Beta' })
  f.share({ id: east.id })

  const filters = { device: old.id, team: old.teamId, action: 'share', generation }
  const first = f.query(filters)
  const cursor = first.nextCursor
  assert.match(cursor, /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/)
  assert.deepEqual(first, { ...page(f, expected, filters), items: expected.slice(0, 20), nextCursor: cursor })
  for (const changed of [
    { ...filters, generation: '1' }, { ...filters, generation: '2' },
    { device: old.id, team: old.teamId, action: 'share' }, { ...filters, team: currentBeta.teamId },
    { ...filters, action: 'revoke' }, { ...filters, device: east.id },
  ]) {
    assert.throws(() => f.query({ ...changed, cursor }), expired)
  }
  assert.throws(() => f.query({ ...filters, cursor }, otherAdmin), expired)
  assert.deepEqual(f.query({ ...filters, cursor }), { ...page(f, expected.slice(20), filters), total: 21 })

  const past = { device: old.id, generation: '1' }
  assert.deepEqual(f.query(past, otherAdmin), page(f, [
    event(old, 'revoke', 0), event(old, 'share', 0, 'admin'),
  ], past, otherAdmin))
  const absent = { ...past, generation: '2' }
  assert.deepEqual(f.query(absent), page(f, [], absent))
  assert.deepEqual(f.access(), [
    [admin, 20, 20], [admin, 20, 1], [otherAdmin, 20, 2], [admin, 20, 0],
  ].map(([actor, offset, count]) => ({
    organization_id: 'org', actor_hash: actorHash(actor), recorded_at: iso(offset), returned_count: count,
  })))
})

test('paginates 20+1 and binds the cursor to principal, filters and matching changes', t => {
  const f = fixture(t)
  const expected = shareHistory(f, 21)
  const filters = { device: 'pc-west', team: 'Alpha', action: 'share' }
  const first = f.query(filters)
  const cursor = first.nextCursor
  assert.match(cursor, /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/)
  assert.ok(cursor.length <= 512)
  assert.deepEqual(first, { ...page(f, expected, filters), items: expected.slice(0, 20), nextCursor: cursor })
  const continuation = { ...filters, cursor }
  const [payload, signature] = cursor.split('.')
  const tampered = `${payload}.${signature[0] === 'A' ? 'B' : 'A'}${signature.slice(1)}`
  for (const query of [
    { ...continuation, cursor: 'bad' }, { ...continuation, cursor: tampered },
    { ...continuation, action: 'revoke' }, { ...continuation, team: 'Beta' },
    { ...continuation, device: 'pc-east' },
  ]) {
    assert.throws(() => f.query(query), expired)
  }
  assert.throws(() => f.query(continuation, otherAdmin), expired)
  assert.deepEqual(f.access().map(row => row.returned_count), [20])

  f.book()
  f.share({ teamId: 'Beta' })
  assert.deepEqual(f.query(continuation), { ...page(f, expected.slice(20), filters), total: 21 })
  assert.deepEqual(f.access().map(row => row.returned_count), [20, 1])
  f.share()
  assert.throws(() => f.query(continuation), expired)

  const fresh = f.query(filters)
  f.open({ sites: ['west'], assets: devices.slice(0, 1) })
  assert.notEqual(f.me().scopeRevision, fresh.scopeRevision)
  assert.throws(() => f.query({ ...filters, cursor: fresh.nextCursor }), expired)
})

test('continuation pages keep the original cursor issue time', t => {
  const f = fixture(t)
  const expected = shareHistory(f, 41)
  const filters = { action: 'share' }
  const issuedAt = 50
  f.time(issuedAt)
  const first = f.query(filters)
  f.time(issuedAt + ttl - 1)
  const second = f.query({ ...filters, cursor: first.nextCursor })
  assert.deepEqual(second, {
    ...page(f, expected, filters), items: expected.slice(20, 40), nextCursor: second.nextCursor,
  })
  assert.match(second.nextCursor, /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/)
  assert.deepEqual(f.query({ ...filters, cursor: second.nextCursor }),
    { ...page(f, expected.slice(40), filters), total: 41 })
  f.time(issuedAt + ttl)
  assert.throws(() => f.query({ ...filters, cursor: second.nextCursor }), expired)
  assert.deepEqual(f.access().map(row => row.returned_count), [20, 20, 1])
})

test('access audit failure rolls back trigger writes and records one access per successful retry', t => {
  const f = fixture(t)
  const grant = f.share()
  const filters = { action: 'share' }
  const selected = grantQuery(grant)
  f.inspect.exec(`
    CREATE TABLE fixture_probe (attempt INTEGER NOT NULL);
    CREATE TRIGGER fixture_access_failure BEFORE INSERT ON team_book_audit_access
    BEGIN INSERT INTO fixture_probe VALUES (1); SELECT RAISE(IGNORE); END;
  `)
  assert.throws(() => f.query(filters), unavailable)
  assert.throws(() => f.query(selected), unavailable)
  assert.deepEqual(f.access(), [])
  assert.deepEqual(f.inspect.prepare('SELECT attempt FROM fixture_probe').all(), [])
  f.inspect.exec('DROP TRIGGER fixture_access_failure')
  assert.deepEqual(f.query(filters), page(f, [event(grant, 'share', 0)], filters))
  assert.deepEqual(f.access().map(row => row.returned_count), [1])
  assert.deepEqual(f.query(selected), page(f, [event(grant, 'share', 0)], selected))
  assert.deepEqual(f.access().map(row => row.returned_count), [1, 1])
})

const accessFaults = [
  ['deletes the new access', 'DELETE FROM team_book_audit_access WHERE rowid = NEW.rowid'],
  ['changes the new access', 'UPDATE team_book_audit_access SET returned_count = 0 WHERE rowid = NEW.rowid'],
  ['changes existing history', "DELETE FROM team_book_audit WHERE action = 'revoke'"],
]

for (const [name, statement] of accessFaults) {
  test(`rolls back and allows a retry when an access trigger ${name}`, t => {
    const f = fixture(t)
    const grant = f.share()
    f.time(1)
    f.revoke(grant.grantId)
    const expected = page(f, [event(grant, 'revoke', 1), event(grant, 'share', 0)])
    assert.deepEqual(f.query(), expected)
    const accesses = f.access()
    const history = f.inspect.prepare('SELECT rowid, * FROM team_book_audit ORDER BY rowid')
    const before = history.all()

    f.time(2)
    f.inspect.exec(`
      CREATE TRIGGER fixture_access_failure AFTER INSERT ON team_book_audit_access
      BEGIN ${statement}; END;
    `)
    assert.throws(() => f.query(), unavailable)
    assert.deepEqual(f.access(), accesses)
    assert.deepEqual(history.all(), before)

    f.inspect.exec('DROP TRIGGER fixture_access_failure')
    assert.deepEqual(f.query(), expected)
    assert.deepEqual(f.access(), [...accesses, {
      organization_id: 'org', actor_hash: actorHash(admin), recorded_at: iso(2), returned_count: 2,
    }])
  })
}

const pairFaults = [
  ['missing original share', 'revoke', ["DELETE FROM team_book_audit WHERE action = 'share' AND grant_id = ?"]],
  ['duplicate share', 'revoke', ["INSERT INTO team_book_audit SELECT * FROM team_book_audit WHERE action = 'share' AND grant_id = ?"]],
  ['duplicate revoke', 'share', ["INSERT INTO team_book_audit SELECT * FROM team_book_audit WHERE action = 'revoke' AND grant_id = ?"]],
  ['wrong device', 'share', ["UPDATE team_book_audit SET id = 'other-device' WHERE action = 'revoke' AND grant_id = ?"]],
  ['wrong team', 'share', ["UPDATE team_book_audit SET team_id = 'Beta' WHERE action = 'revoke' AND grant_id = ?"]],
  ['wrong site', 'share', ["UPDATE team_book_audit SET site_id = 'other-site' WHERE action = 'revoke' AND grant_id = ?"]],
  ['wrong generation', 'share', ["UPDATE team_book_audit SET generation = 99 WHERE action = 'revoke' AND grant_id = ?"]],
  ['wrong expiry', 'share', ["UPDATE team_book_audit SET expires_at = recorded_at WHERE action = 'revoke' AND grant_id = ?"]],
  ['revoke before share time', 'share', ["UPDATE team_book_audit SET recorded_at = '2025-12-31T23:59:59.999Z' WHERE action = 'revoke' AND grant_id = ?"]],
  ['revoke at expiry', 'share', ["UPDATE team_book_audit SET recorded_at = expires_at WHERE action = 'revoke' AND grant_id = ?"]],
  ['reversed insertion order', 'revoke', [
    "INSERT INTO team_book_audit SELECT * FROM team_book_audit WHERE action = 'share' AND grant_id = ?",
    "DELETE FROM team_book_audit WHERE rowid = (SELECT min(rowid) FROM team_book_audit WHERE action = 'share' AND grant_id = ?)",
  ]],
]

for (const [name, action, statements] of pairFaults) {
  test(`rejects an off-page grant with ${name} even when its counterpart is filtered out`, t => {
    const f = fixture(t)
    const oldest = shareHistory(f, 21).at(-1)
    const filters = { device: 'pc-west', team: 'Alpha', action }
    const first = f.query(filters)
    assert.equal(first.total, 21)
    assert.match(first.nextCursor, /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/)
    for (const sql of statements) assert.equal(f.inspect.prepare(sql).run(oldest.grantId).changes, 1)
    assert.throws(() => f.query(filters), unavailable)
    assert.throws(() => f.query({ ...filters, cursor: first.nextCursor }), unavailable)
    assert.deepEqual(f.access().map(row => row.returned_count), [20])
  })
}

test('rejects malformed matching rows before disclosing any page', t => {
  const f = fixture(t)
  const grant = f.share()
  f.inspect.prepare("UPDATE team_book_audit SET actor_hash = 'invalid' WHERE grant_id = ?").run(grant.grantId)
  assert.throws(() => f.query(), unavailable)
  assert.deepEqual(f.access(), [])
})
