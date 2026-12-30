import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { createTeamRoster } from '../roster.mjs'
import { openTeamPersistence } from './database.mjs'

const org = 'synthetic-org'
const identity = { issuer: 'issuer', subject: 'viewer', source: 'oidc', revision: 'initial' }
const members = new Map([['viewer', { ...identity, id: 'viewer', enabled: true, role: 'viewer',
  organizationId: org, sites: ['site'], groups: ['group'] }]])
const entry = id => [id, { id, siteId: 'site', groupId: 'group' }]
const catalog = new Map([entry('first'), entry('second')])
const unavailable = { message: 'team-persistence-unavailable' }

test('a hidden viewer refreshed during review keeps its persisted alias and team', async t => {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  const persistence = openTeamPersistence(db, org)
  const initial = persistence.load(members, catalog)
  initial.overlays.set('viewer', { ...identity, teamId: 'first', alias: 'Private' })
  persistence.commit(initial.revision, initial.overlays)

  let now = 1000
  let viewer = { ...members.get('viewer'), label: 'Viewer', permissions: [], syncedAt: now }
  const admin = (id, site) => ({
    ...viewer, id, subject: id, label: id, role: 'admin', sites: [site], permissions: ['member.read'],
  })
  const narrow = admin('narrow', 'other')
  const owner = admin('owner', 'site')
  const directory = {
    list: () => [narrow, owner, viewer],
    resolve: ({ subject }) => directory.list().find(member => member.subject === subject),
  }
  let race = true
  const orgConsole = {
    review(actor) {
      const checkedAt = now
      const rows = actor === narrow ? [narrow] : [owner, viewer]
      if (race) {
        race = false
        viewer = { ...viewer, syncedAt: ++now }
      }
      return { organizationId: org, principalId: actor.id, scopeRevision: actor.id,
        checkedAt, directorySyncedAt: actor.syncedAt, rows }
    },
  }
  let loads = 0
  const roster = createTeamRoster({
    organizationId: org, directory, orgConsole, clock: () => now,
    teams: [...catalog.values()].map(team => ({ ...team, label: team.id })),
    persistence: {
      ...persistence,
      load(...args) {
        loads++
        return persistence.load(...args)
      },
    },
  })
  await assert.rejects(roster.read(narrow), { status: 409, code: 'team-roster-stale' })
  assert.equal(loads, 0)
  assert.deepEqual((await roster.read(narrow)).rows, [])
  assert.deepEqual((await roster.read(owner)).rows, [{
    id: 'viewer', label: 'Viewer', alias: 'Private', teamId: 'first', eligibleTeamIds: ['first', 'second'],
  }])
})

test('catalog upgrade and cleanup share a CAS across connections and restart', t => {
  const dir = mkdtempSync(join(tmpdir(), 'rete-team-catalog-'))
  const file = join(dir, 'teams.sqlite')
  const connections = []
  t.after(() => {
    for (const db of connections) if (db.isOpen) db.close()
    rmSync(dir, { recursive: true, force: true })
  })
  function connect() {
    const db = new DatabaseSync(file)
    connections.push(db)
    return db
  }
  const a = connect(), b = connect()
  const first = openTeamPersistence(a, org)
  const initial = first.load(members, catalog)
  initial.overlays.set('viewer', { ...identity, teamId: 'first', alias: 'Before' })
  first.commit(initial.revision, initial.overlays)
  const pending = first.load(members, new Map([...catalog].reverse()))
  const newer = openTeamPersistence(b, org, { catalogGeneration: 2 })
  const reduced = new Map([entry('second')])
  const next = newer.load(members, reduced)
  assert.equal(next.dirty, true)
  assert.equal(next.overlays.get('viewer').teamId, null)
  b.exec(`CREATE TEMP TRIGGER substitute AFTER INSERT ON main.team_roster_overlays
    BEGIN UPDATE team_roster_overlays
      SET payload=CAST(replace(CAST(payload AS TEXT),'Before','Altered') AS BLOB); END`)
  assert.throws(() => newer.commit(next.revision, next.overlays), unavailable)
  assert.equal(openTeamPersistence(a, org).load(members, catalog).overlays.get('viewer').teamId, 'first')
  b.exec('DROP TRIGGER temp.substitute')
  newer.commit(next.revision, next.overlays)
  assert.throws(() => first.commit(pending.revision, pending.overlays), unavailable)
  assert.throws(() => first.load(members, catalog), unavailable)
  a.close()
  b.close()
  const reopened = connect()
  assert.throws(() => openTeamPersistence(reopened, org), unavailable)
  const current = openTeamPersistence(reopened, org, { catalogGeneration: 2 })
  assert.throws(() => current.load(members, catalog), unavailable)
  const restored = current.load(members, reduced)
  assert.equal(restored.overlays.get('viewer').teamId, null)
  assert.equal(restored.overlays.get('viewer').alias, 'Before')
})

test('catalog covers every scope including ineligible teams and rejects corrupt metadata', t => {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  for (const catalogGeneration of [0, -1, 1.5, '1', Number.MAX_SAFE_INTEGER + 1]) {
    assert.throws(() => openTeamPersistence(db, org, { catalogGeneration }), unavailable)
  }
  const persistence = openTeamPersistence(db, org)
  persistence.load(new Map(), catalog)
  for (const field of ['siteId', 'groupId']) {
    const changed = new Map(catalog)
    changed.set('second', { ...catalog.get('second'), [field]: 'other' })
    assert.throws(() => persistence.load(new Map(), changed), unavailable)
  }
  db.exec('UPDATE team_roster_state SET catalog_generation=2')
  assert.throws(() => openTeamPersistence(db, org, { catalogGeneration: 3 }), unavailable)
})
