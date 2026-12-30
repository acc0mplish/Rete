import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { incoming, origin } from './organization/oidc-fixture.mjs'
import { command, headers, route, setup } from './organization/teams/checks-fixture.mjs'
import { denied, snapshot } from './organization/teams/checks-wire.mjs'
import { createTeamEndpoint } from './organization/teams/endpoint.mjs'
import { createTeamRoster } from './organization/teams/roster.mjs'
import { openTeamPersistence } from './organization/teams/storage/database.mjs'
import './organization/teams/storage/database.test.mjs'
import './organization/teams/storage/atomicity.test.mjs'
import './organization/teams/storage/catalog.test.mjs'

const organizationId = 'synthetic-org'
const alias = 'Private synthetic alias'
const teams = [
  { id: 'inside', label: 'Inside', siteId: 's1', groupId: 'group-1' },
  { id: 'second', label: 'Second', siteId: 's1', groupId: 'group-1' },
]
const viewer = value => value.rows.find(row => row.id === 'viewer')

async function storageFixture(t) {
  const fixture = await setup(t)
  const cookie = await fixture.cookie()
  const directory = mkdtempSync(join(tmpdir(), 'rete-team-storage-'))
  const connections = new Set()
  t.after(() => {
    for (const db of connections) db.close()
    rmSync(directory, { recursive: true, force: true })
  })
  function open(catalog = teams, wrap = persistence => persistence, catalogGeneration = 1) {
    const db = new DatabaseSync(join(directory, 'roster.sqlite'))
    connections.add(db)
    const persistence = wrap(openTeamPersistence(db, organizationId, { catalogGeneration }))
    const roster = createTeamRoster({ ...fixture, organizationId, teams: catalog, persistence })
    const endpoint = createTeamEndpoint({ origin, orgConsole: fixture.orgConsole, roster })
    const read = (sessionCookie = cookie) => endpoint(incoming('GET', route, { origin, cookie: sessionCookie }))
    const change = input => endpoint(incoming('POST', route, { ...headers, cookie }), JSON.stringify(input))
    return {
      roster, endpoint, read, change,
      close() {
        db.close()
        connections.delete(db)
      },
      async view() {
        return snapshot(await read(), fixture.clock())
      },
    }
  }
  const list = fixture.directory.list
  function transformViewer(transform) {
    fixture.directory.list = () => list().flatMap(member =>
      member.id === 'viewer' ? transform(member) : [member])
  }
  return { fixture, open, transformViewer }
}

async function populate(server, clock) {
  const initial = await server.view()
  const assigned = snapshot(await server.change(command(initial, 'assign', 'inside')), clock())
  assert.equal(viewer(assigned).teamId, 'inside')
  const edited = snapshot(await server.change(command(assigned, 'edit', alias)), clock())
  assert.equal(viewer(edited).alias, alias)
  return edited
}

test('signed roster restores assignment and alias after database and roster replacement', async t => {
  const { fixture, open } = await storageFixture(t)
  const original = open()
  const before = await populate(original, fixture.clock)
  original.close()

  const restarted = open()
  const after = await restarted.view()
  assert.deepEqual(viewer(after), viewer(before))
  assert.equal(after.scopeRevision, before.scopeRevision)
  assert.notEqual(after.version, before.version)
  denied(await restarted.change(command(before, 'edit', null)), 409)
  fixture.revokeDirectory()
  denied(await restarted.read(), 401, [alias])
  fixture.restoreDirectory()
  const fresh = snapshot(await restarted.read(await fixture.cookie()), fixture.clock())
  assert.equal(viewer(fresh).alias, alias)
  assert.notEqual(fresh.scopeRevision, before.scopeRevision)
})

test('independent readers reject stale commands after another connection commits', async t => {
  const { fixture, open } = await storageFixture(t)
  const first = open()
  const second = open()
  const initial = await first.view()
  const outdated = await second.view()
  const cleared = snapshot(await first.change(command(initial, 'assign', null)), fixture.clock())
  assert.equal((await second.view()).version, outdated.version)
  assert.equal((await first.change(command(cleared, 'edit', alias))).status, 200)
  denied(await second.change(command(outdated, 'assign', 'inside')), 409)
  const fresh = await second.view()
  assert.equal(viewer(fresh).alias, alias)
  assert.equal(viewer(fresh).teamId, null)
  assert.notEqual(fresh.version, outdated.version)
  const assigned = snapshot(await second.change(command(fresh, 'assign', 'inside')), fixture.clock())
  assert.equal(viewer(assigned).teamId, 'inside')
  assert.deepEqual(viewer(await first.view()), viewer(assigned))
})

for (const [name, transform, visible] of [
  ['revoked', () => [], false],
  ['disabled', member => [{ ...member, enabled: false }], false],
  ['new authority generation', member => [{ ...member, revision: 'replacement-generation' }], true],
  ['promoted', member => [{ ...member, role: 'admin' }], false],
]) {
  test(`signed roster purges overlays for a ${name} viewer`, async t => {
    const { fixture, open, transformViewer } = await storageFixture(t)
    const original = open()
    await populate(original, fixture.clock)
    original.close()
    transformViewer(transform)
    const restarted = open()
    const current = viewer(await restarted.view())
    if (visible) {
      assert.equal(current.alias, null)
      assert.equal(current.teamId, null)
    } else {
      assert.equal(current, undefined)
    }
    restarted.close()
    transformViewer(member => [member])
    const restored = viewer(await open().view())
    assert.equal(restored.alias, null)
    assert.equal(restored.teamId, null)
  })
}

test('removing a team clears the assignment across restart and keeps the alias', async t => {
  const { fixture, open } = await storageFixture(t)
  const original = open()
  await populate(original, fixture.clock)
  original.close()
  const reduced = open(teams.slice(1), undefined, 2)
  const row = viewer(await reduced.view())
  assert.deepEqual(row.eligibleTeamIds, ['second'])
  assert.equal(row.teamId, null)
  assert.equal(row.alias, alias)
  reduced.close()
  const restored = viewer(await open(teams, undefined, 3).view())
  assert.equal(restored.teamId, null)
  assert.equal(restored.alias, alias)
})

test('storage runs after signed authorization and failures preserve the last good snapshot', async t => {
  const { open } = await storageFixture(t)
  let loads = 0
  let failCommit = false
  const server = open(teams, persistence => ({
    ...persistence,
    load(...args) {
      loads++
      return persistence.load(...args)
    },
    commit(...args) {
      if (failCommit) throw Object.assign(new Error(alias), { status: 403 })
      return persistence.commit(...args)
    },
  }))
  denied(await server.endpoint(incoming('GET', route, { origin })), 401)
  assert.equal(loads, 0)
  const before = await server.view()
  denied(await server.change(command(before, 'assign', 'outside')), 403)
  assert.equal(loads, 1)
  const audit = server.roster.audit()
  failCommit = true
  const edit = command(before, 'edit', alias)
  assert.equal(denied(await server.change(edit), 409, [alias]), 'team-roster-stale')
  assert.deepEqual(server.roster.audit(), audit)
  assert.deepEqual(await server.view(), before)
  failCommit = false
  assert.equal((await server.change(edit)).status, 200)
  assert.deepEqual(server.roster.audit().at(-1), { action: 'edit', status: 200 })
  server.close()
  assert.equal(denied(await server.read(), 409, [alias]), 'team-roster-stale')
})

test('older signed roster cannot prune a newer assignment on read or change', async t => {
  const { open, fixture } = await storageFixture(t)
  const old = open(teams.slice(0, 1))
  const before = await old.view()
  const current = open(teams, undefined, 2)
  const assigned = snapshot(await current.change(command(await current.view(), 'assign', 'second')), fixture.clock())
  denied(await old.read(), 409)
  denied(await old.change(command(before, 'edit', alias)), 409)
  assert.throws(() => open())
  denied(await open(teams.slice(0, 1), undefined, 2).read(), 409)
  assert.deepEqual(await current.view(), assigned)
  assert.equal(viewer(await open(teams, undefined, 2).view()).teamId, 'second')
})
