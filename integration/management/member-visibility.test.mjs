import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { createMemberScopes, reconcileMemberScopes } from './registry/member-scopes.mjs'
import { indexMemberTeams } from './registry/member-teams.mjs'

test('existing share scope intersects current team, site, generation, and active grant', t => {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  reconcileMemberScopes(db)
  const members = new Map([
    ['admin', 'admin', []], ['reader', 'viewer', ['west']],
    ['wrong-site', 'viewer', ['east']], ['wrong-team', 'viewer', ['west']],
  ].map(([id, role, sites]) => [id, { id, role, sites, label: id, subject: id, issuer: 'fixture' }]))
  const memberTeams = indexMemberTeams([{ id: 'team', label: 'Team', memberIds: ['reader', 'wrong-site'] }])
  const device = {
    id: 'device', site: 'west', generation: 2, binding: '10000000-0000-4000-8000-000000000001',
  }
  const grant = '10000000-0000-4000-8000-000000000002'
  const expected = { grant, device: device.id, siteId: device.site, generation: device.generation, team: 'team' }
  const notFound = { status: 404, code: 'not-found' }
  let active = true
  const read = createMemberScopes({
    db, organizationId: 'org', members, memberTeams,
    scope: member => ({
      configured: member, revision: 'current', admin: member.role === 'admin',
      allowed: new Set(member.role === 'admin' ? ['west', 'east'] : member.sites),
    }),
    transact: operation => operation(),
    findBound: new Map([[device.id, device]]),
    inScope: (row, allowed) => allowed.has(row.site),
    withActiveGrant(query, operation) {
      assert.deepEqual(query, expected)
      if (!active) throw Object.assign(new Error('not-found'), notFound)
      return operation()
    },
  })
  const query = new URLSearchParams({ role: 'viewer', site: 'west', device: 'device', generation: '2', team: 'team', grant })
  const admin = members.get('admin')
  const page = read(admin, query, true)
  assert.equal(page.scopeRevision, 'current')
  assert.equal(page.grant, grant)
  assert.deepEqual(page.items.map(({ id, siteIds }) => [id, siteIds]), [['reader', ['west']]])
  assert.deepEqual(page.coverage, { total: 2, otherSites: 1, unassigned: 0 })

  members.get('reader').sites = []
  const changed = read(admin, query, true)
  assert.deepEqual(changed.items, [])
  assert.deepEqual(changed.coverage, { total: 2, otherSites: 1, unassigned: 1 })
  device.generation++
  assert.throws(() => read(admin, query, true), notFound)
  device.generation--
  active = false
  assert.throws(() => read(admin, query, true), notFound)
  assert.throws(() => read(members.get('reader'), query, true), { status: 403, code: 'forbidden' })
  assert.deepEqual(db.prepare('SELECT returned_count FROM member_scope_read_audit ORDER BY rowid')
    .all().map(row => row.returned_count), [1, 0])
})
