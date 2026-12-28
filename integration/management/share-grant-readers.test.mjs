import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { createRegistry } from './registry.mjs'
import { actorHash } from './registry/receipts.mjs'

const start = Date.parse('2026-01-01T00:00:00.000Z')
const hour = 3_600_000
const missing = { status: 404, code: 'not-found' }
const invalid = { status: 400, code: 'invalid-query' }
const cursorExpired = { status: 400, code: 'cursor-expired' }
const member = (id, sites, role = 'viewer') => ({ id, subject: id, issuer: 'fixture', label: id, role, sites })
const admin = member('admin', [], 'admin')
const otherAdmin = member('other-admin', [], 'admin')
const readers = Array.from({ length: 21 }, (_, index) => member(`reader-${String(index).padStart(2, '0')}`, ['west']))
const remote = member('remote-reader', ['east'])
const outsider = member('unshared-reader', ['west'])
const target = { device: 'pc-west', generation: 1, site: 'west', team: 'support', role: 'viewer' }

function fixture(t) {
  t.mock.timers.enable({ apis: ['Date'], now: start })
  const directory = mkdtempSync(join(tmpdir(), 'rete-share-grant-readers-'))
  const db = join(directory, 'registry.sqlite')
  const inspect = new DatabaseSync(db)
  let registry
  t.after(() => {
    registry?.close()
    inspect.close()
    rmSync(directory, { recursive: true, force: true })
  })
  registry = createRegistry({
    db,
    organization: { id: 'org', label: 'Fixture organization' },
    sites: ['west', 'east'].map(id => ({ id, label: id })),
    devices: [target.device, 'pc-sibling'].map((id, index) => ({
      id, name: id, site: target.site, generation: target.generation, fingerprint: ['a', 'b'][index].repeat(64),
    })),
    members: [admin, otherAdmin, remote, outsider, ...readers.toReversed()],
    memberTeams: [
      { id: target.team, label: 'Support', memberIds: [...readers.map(({ id }) => id), remote.id] },
      { id: 'operations', label: 'Operations', memberIds: [outsider.id] },
    ],
  })

  return {
    read: (query, actor = admin) => registry.memberScopes(actor, new URLSearchParams(query)),
    share(revision = registry.teamBook(otherAdmin).revision, id = target.device, teamId = target.team) {
      return registry.teamBook(otherAdmin, {
        action: 'share', revision, id, teamId, editVersion: registry.detail(otherAdmin, id).device.editVersion,
      })
    },
    revoke: (revision, grantId) => registry.teamBook(otherAdmin, { action: 'revoke', revision, grantId }),
    reassign() {
      const { id, editVersion } = registry.detail(otherAdmin, target.device).device
      registry.assign(otherAdmin, { targets: [{ id, editVersion }], changes: { group: 'New group' } })
    },
    time: offset => t.mock.timers.setTime(start + offset),
    audit: () => inspect.prepare('SELECT * FROM member_scope_read_audit ORDER BY rowid').all()
      .map(row => ({ ...row })),
  }
}

const auditRow = (returned_count, offset = 0) => ({
  organization_id: 'org', actor_hash: actorHash(admin), recorded_at: new Date(start + offset).toISOString(), returned_count,
})

test('grant readers page the team and site intersection, then reject revoked grants and reused cursors', t => {
  const f = fixture(t)
  const shared = f.share()
  const grant = shared.items[0].grantId
  const query = { ...target, grant }
  const first = f.read(query)
  const cursor = first.nextCursor
  assert.ok(cursor)
  assert.equal(first.grant, grant)
  assert.deepEqual(first.counts, { admin: 0, viewer: 21 })
  const second = f.read({ ...query, cursor })
  assert.equal(second.grant, grant)
  assert.equal(second.nextCursor, null)
  assert.equal(first.items.length, 20)
  assert.equal(second.items.length, 1)
  assert.deepEqual([...first.items, ...second.items], readers.map(({ id, label, role }) => ({
    id, label, role, siteIds: [target.site], teamIds: [target.team],
  })))

  const revoked = f.revoke(shared.revision, grant)
  assert.throws(() => f.read({ ...query, cursor }), missing)
  const replacement = f.share(revoked.revision).items[0].grantId
  assert.notEqual(replacement, grant)
  assert.throws(() => f.read(query), missing)
  assert.throws(() => f.read({ ...query, cursor }), missing)
  assert.throws(() => f.read({ ...query, grant: replacement, cursor }), cursorExpired)
  const fresh = f.read({ ...query, grant: replacement })
  assert.equal(fresh.grant, replacement)
  assert.deepEqual(fresh.items, first.items)
  assert.deepEqual(f.audit(), [20, 1, 20].map(count => auditRow(count)))
})

test('active grants require the exact device, generation, site and team', t => {
  const f = fixture(t)
  const shared = f.share()
  const sibling = f.share(shared.revision, 'pc-sibling')
  const otherTeam = f.share(sibling.revision, target.device, 'operations')
  const grant = shared.items[0].grantId
  assert.equal(otherTeam.items.length, 3)
  const query = { ...target, grant }
  for (const mismatch of [{ device: 'pc-sibling' }, { generation: 2 }, { site: 'east' }, { team: 'operations' }]) {
    assert.throws(() => f.read({ ...query, ...mismatch }), missing, JSON.stringify(mismatch))
  }
  assert.throws(() => f.read({ ...query, grant: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' }), missing)
  assert.deepEqual(f.audit(), [])
})

test('grant readers recheck expiration on the next page before the cursor itself expires', t => {
  const f = fixture(t)
  const query = { ...target, grant: f.share().items[0].grantId }
  f.time(hour - 60_000)
  const { nextCursor: cursor } = f.read(query)
  assert.ok(cursor)
  f.time(hour)
  assert.throws(() => f.read({ ...query, cursor }), missing)
  assert.deepEqual(f.audit(), [auditRow(20, hour - 60_000)])
})

test('assignment edits invalidate grant reads while ordinary device scope still works', t => {
  const f = fixture(t)
  const query = { ...target, grant: f.share().items[0].grantId }
  const { nextCursor: cursor } = f.read(query)
  assert.ok(cursor)
  f.reassign()
  assert.throws(() => f.read({ ...query, cursor }), missing)
  const ordinary = f.read(target)
  assert.equal(Object.hasOwn(ordinary, 'grant'), false)
  assert.equal(ordinary.items.length, 20)
  assert.deepEqual(f.audit(), [auditRow(20), auditRow(20)])
})

test('grant queries require administrator access and reject malformed combinations without auditing', t => {
  const f = fixture(t)
  const query = { ...target, grant: f.share().items[0].grantId }
  for (const input of [query, { grant: 'bad' }]) {
    assert.throws(() => f.read(input, { ...readers[0], role: 'admin' }), { status: 403, code: 'forbidden' })
  }
  for (const key of ['role', 'team', 'device', 'generation', 'site']) {
    const params = new URLSearchParams(query)
    params.delete(key)
    assert.throws(() => f.read(params), invalid, `missing ${key}`)
  }
  for (const change of [
    { grant: '' }, { grant: 'bad' }, { grant: 'AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA' },
    { grant: 'aaaaaaaa-aaaa-5aaa-8aaa-aaaaaaaaaaaa' }, { grant: 'aaaaaaaa-aaaa-4aaa-7aaa-aaaaaaaaaaaa' },
    { role: 'admin' }, { team: '*' }, { team: '~' }, { generation: '01' },
    { member: readers[0].id }, { name: 'reader' },
  ]) {
    assert.throws(() => f.read({ ...query, ...change }), invalid, JSON.stringify(change))
  }
  const duplicate = new URLSearchParams(query)
  duplicate.append('grant', query.grant)
  assert.throws(() => f.read(duplicate), invalid)
  assert.deepEqual(f.audit(), [])
})

test('ordinary scope keeps name and member filters, its response shape and per-page audit', t => {
  const f = fixture(t)
  const query = { ...target, grant: f.share().items[0].grantId }
  const granted = f.read(query)
  const named = { ...target, name: 'reader' }
  const first = f.read(named)
  assert.equal(first.name, named.name)
  assert.equal(Object.hasOwn(first, 'grant'), false)
  assert.deepEqual(first.items, granted.items)
  assert.ok(first.nextCursor)
  assert.ok(granted.nextCursor)
  assert.throws(() => f.read({ ...named, cursor: granted.nextCursor }), cursorExpired)
  assert.throws(() => f.read({ ...query, cursor: first.nextCursor }), cursorExpired)
  const second = f.read({ ...named, cursor: first.nextCursor })
  assert.equal(Object.hasOwn(second, 'grant'), false)
  assert.deepEqual(second.items.map(({ id }) => id), [readers[20].id])
  assert.equal(second.nextCursor, null)
  const selected = f.read({ ...target, member: readers[0].id })
  assert.deepEqual(selected.items, first.items.slice(0, 1))
  const empty = f.read({ ...target, member: outsider.id })
  assert.deepEqual(empty.items, [])
  assert.deepEqual(f.audit(), [20, 20, 1, 1, 0].map(count => auditRow(count)))
})
