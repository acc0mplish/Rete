import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { DatabaseSync } from 'node:sqlite'
import { createTeamRoster } from '../roster.mjs'
import { openTeamPersistence } from './database.mjs'
const org = 'synthetic-org', otherOrg = 'synthetic-other', issuer = 'https://issuer.invalid'
const source = 'oidc', start = 1_800_000_000_000, teamId = 'inside', spareTeamId = 'depot'
const generation = randomUUID(), nextGeneration = randomUUID(), alias = 'synthetic-alias'
function member(id, fields = {}) {
  return { organizationId: org, id, issuer, subject: `${id}-subject`, label: id, role: 'viewer',
    source, enabled: true, permissions: ['device.read'], sites: ['s1'], groups: ['group-1'],
    syncedAt: start, revision: generation, ...fields }
}
const team = (id, siteId = 's1', groupId = 'group-1') => ({ id, label: id, siteId, groupId })
const catalog = (teams = [team(teamId), team(spareTeamId)]) =>
  new Map(teams.map(entry => [entry.id, { ...entry }]))
const mapOf = entries => new Map(entries.map(entry => [entry.id, entry]))
const overlay = (saved, fields = {}) => ({ issuer: saved.issuer, subject: saved.subject,
  source: saved.source, revision: saved.revision, teamId: null, alias: null, ...fields })
function cell(value) {
  if (!(value instanceof Uint8Array)) return value
  const bytes = Buffer.from(value)
  return `${bytes.toString('hex')}:${bytes.toString('utf8')}`
}
function dump(db) {
  const tables = db.prepare(`SELECT name FROM sqlite_master
    WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name`).all()
  return tables.map(({ name }) => [name, db.prepare(`SELECT * FROM "${name.replaceAll('"', '""')}"`)
    .all().map(row => JSON.stringify(Object.entries(row).map(([key, value]) => [key, cell(value)])))
    .sort()])
}
const rows = db => dump(db).flatMap(([, entries]) => entries)
function tempDb(t) {
  const dir = mkdtempSync(join(tmpdir(), 'rete-team-')), file = join(dir, 'teams.sqlite'), opened = []
  t.after(() => {
    for (const db of opened) { try { db.close() } catch {} }
    rmSync(dir, { recursive: true, force: true })
  })
  return { open() { const db = new DatabaseSync(file); opened.push(db); return db } }
}
test('reloads canonical overlays across connections without persisting raw identity', t => {
  const temp = tempDb(t), db = temp.open(), persistence = openTeamPersistence(db, org)
  assert.deepEqual([Object.isFrozen(persistence), persistence.organizationId], [true, org])
  const viewer = member('viewer'), members = mapOf([viewer]), teams = catalog()
  const initial = persistence.load(members, teams)
  assert.deepEqual([initial.dirty, initial.overlays.size], [false, 0])
  const aliasRevision = randomUUID(), teamRevision = randomUUID()
  const saved = overlay(viewer, { teamId, alias, aliasRevision,
    teamRevisions: new Map([[teamId, teamRevision]]) })
  persistence.commit(initial.revision, new Map([[viewer.id, saved]]), { action: 'edit', status: 200 })
  const loaded = persistence.load(members, teams), restored = loaded.overlays.get(viewer.id)
  assert.deepEqual([loaded.dirty, restored.issuer, restored.subject, restored.source,
    restored.revision, restored.teamId, restored.alias, restored.aliasRevision],
  [false, issuer, viewer.subject, source, generation, teamId, alias, aliasRevision])
  assert.deepEqual([restored.teamRevisions instanceof Map, restored.teamRevisions.get(teamId)],
    [true, teamRevision])
  const reloaded = openTeamPersistence(temp.open(), org).load(members, teams)
  assert.deepEqual([reloaded.dirty, reloaded.overlays.get(viewer.id).alias,
    reloaded.overlays.get(viewer.id).teamRevisions.get(teamId)], [false, alias, teamRevision])
  const stored = rows(db), audit = stored.filter(row => row.includes('"edit"'))
  assert.ok(audit.length > 0)
  for (const row of audit) assert.ok(!row.includes(alias) && !row.includes(viewer.subject))
  const content = stored.join('\n')
  assert.ok(!content.includes(issuer) && !content.includes(viewer.subject) && !content.includes(source))
  assert.equal(db.prepare('SELECT 1 AS ok').get().ok, 1)
})
test('a stale connection loses compare-and-swap without partial state', t => {
  const temp = tempDb(t), firstDb = temp.open(), secondDb = temp.open()
  const first = openTeamPersistence(firstDb, org), second = openTeamPersistence(secondDb, org)
  const viewer = member('viewer'), observer = member('observer'), members = mapOf([viewer, observer])
  const teams = catalog(), initial = first.load(members, teams)
  first.commit(initial.revision, new Map([['viewer', overlay(viewer, {
    alias: 'initial-alias', aliasRevision: randomUUID() })] ]))
  const seenFirst = first.load(members, teams), seenSecond = second.load(members, teams)
  assert.equal(seenFirst.revision, seenSecond.revision)
  first.commit(seenFirst.revision, new Map([['viewer', overlay(viewer, {
    alias: 'winner-alias', aliasRevision: randomUUID() })] ]), { action: 'edit', status: 200 })
  const snapshot = dump(firstDb)
  assert.throws(() => second.commit(seenSecond.revision, new Map([
    ['viewer', overlay(viewer, { alias: 'loser-alias', aliasRevision: randomUUID() })],
    ['observer', overlay(observer, { alias: 'partial-alias', aliasRevision: randomUUID() })],
  ]), { action: 'edit', status: 200 }))
  assert.deepEqual(dump(firstDb), snapshot)
  const fresh = second.load(members, teams)
  assert.deepEqual([fresh.overlays.get(viewer.id).alias, fresh.overlays.has(observer.id)],
    ['winner-alias', false])
})
test('revoked, changed, role-changed and mismatched accounts purge overlays and signal dirty', t => {
  const temp = tempDb(t), db = temp.open(), persistence = openTeamPersistence(db, org)
  const ids = ['viewer', 'observer', 'editor', 'foreign', 'successor']
  const current = ids.map(id => member(id)), members = mapOf(current), teams = catalog()
  const initial = persistence.load(members, teams)
  const aliases = new Map(current.map(account => [account.id, overlay(account, {
    alias: `alias-${account.id}`, aliasRevision: randomUUID() })]))
  persistence.commit(initial.revision, aliases)
  const valid = persistence.load(members, teams)
  assert.deepEqual([valid.dirty, valid.overlays.size], [false, ids.length])
  const changed = mapOf([
    member('observer', { revision: nextGeneration }), member('editor', { role: 'admin' }),
    member('foreign', { organizationId: otherOrg }),
    member('successor', { subject: 'successor-new-subject' }),
  ])
  const purged = persistence.load(changed, teams)
  assert.deepEqual([purged.dirty, purged.overlays.size], [true, 0])
  persistence.commit(purged.revision, purged.overlays)
  const durable = persistence.load(members, teams)
  assert.deepEqual([durable.dirty, durable.overlays.size], [false, 0])
  assert.throws(() => openTeamPersistence(db, otherOrg))
  assert.throws(() => openTeamPersistence(db))
  assert.throws(() => openTeamPersistence(null, org))
  assert.equal(db.prepare('SELECT 1 AS ok').get().ok, 1)
})
test('missing teams and changed eligibility remove obsolete assignments and revisions', t => {
  const temp = tempDb(t), db = temp.open(), persistence = openTeamPersistence(db, org)
  const viewer = member('viewer'), members = mapOf([viewer]), teams = catalog()
  const initial = persistence.load(members, teams), aliasRevision = randomUUID()
  const teamRevision = randomUUID(), spareRevision = randomUUID()
  const saved = overlay(viewer, { teamId, alias, aliasRevision,
    teamRevisions: new Map([[teamId, teamRevision], [spareTeamId, spareRevision]]) })
  persistence.commit(initial.revision, new Map([[viewer.id, saved]]))
  const whole = persistence.load(members, teams)
  assert.deepEqual([whole.dirty, whole.overlays.get(viewer.id).teamRevisions.size], [false, 2])
  const removedSpare = openTeamPersistence(db, org, { catalogGeneration: 2 }).load(members, catalog([team(teamId)]))
  const afterSpare = removedSpare.overlays.get(viewer.id)
  assert.deepEqual([removedSpare.dirty, afterSpare.alias, afterSpare.aliasRevision,
    afterSpare.teamId, [...afterSpare.teamRevisions]],
  [true, alias, aliasRevision, teamId, [[teamId, teamRevision]]])
  const removedTeam = openTeamPersistence(db, org, { catalogGeneration: 3 }).load(members, catalog([]))
  const afterTeam = removedTeam.overlays.get(viewer.id)
  assert.deepEqual([removedTeam.dirty, afterTeam.alias, afterTeam.teamId,
    afterTeam.teamRevisions instanceof Map, afterTeam.teamRevisions.size],
  [true, alias, null, true, 0])
  const ineligible = persistence.load(mapOf([member('viewer', { sites: ['s2'] })]), teams)
  const afterIneligible = ineligible.overlays.get(viewer.id)
  assert.deepEqual([ineligible.dirty, afterIneligible.alias, afterIneligible.teamId,
    afterIneligible.teamRevisions.size], [true, alias, null, 0])
})
test('commit rejects forged claims and invalid teams without changing stored state', t => {
  const temp = tempDb(t), db = temp.open(), persistence = openTeamPersistence(db, org)
  const viewer = member('viewer'), members = mapOf([viewer]), teams = catalog()
  const initial = persistence.load(members, teams), snapshot = dump(db)
  assert.throws(() => persistence.commit(initial.revision, new Map([
    ['viewer', overlay(viewer, { subject: 'forged-subject' })]])))
  assert.deepEqual(dump(db), snapshot)
  assert.throws(() => persistence.commit(initial.revision, new Map([
    ['viewer', overlay(viewer, { teamId: 'unknown-team' })]])))
  assert.deepEqual(dump(db), snapshot)
  const loaded = persistence.load(members, teams)
  assert.deepEqual([loaded.dirty, loaded.overlays.size], [false, 0])
})
test('roster persists through the storage API and fails closed on storage errors', async t => {
  const temp = tempDb(t), admin = member('admin', { role: 'admin',
    permissions: ['member.read', 'member.assign', 'member.edit'] })
  const viewer = member('viewer'), directory = { list: () => [admin, viewer],
    resolve: identity => (identity.issuer === admin.issuer && identity.subject === admin.subject
      ? admin : null) }
  const scopeRevision = randomUUID()
  const orgConsole = { async review() {
    return { organizationId: org, principalId: admin.id, scopeRevision, checkedAt: start,
      directorySyncedAt: start, rows: [admin, viewer].map(({ id, label, role }) => ({ id, label, role })) }
  } }
  const options = { organizationId: org, orgConsole, directory, clock: () => start,
    teams: [team(teamId)] }
  const persistence = openTeamPersistence(temp.open(), org), roster = createTeamRoster({ ...options, persistence })
  const snapshot = await roster.read({})
  assert.equal(snapshot.rows.find(row => row.id === viewer.id).alias, null)
  const changed = await roster.change({}, { organizationId: org, principalId: admin.id, scopeRevision,
    version: snapshot.version, memberId: viewer.id, action: 'edit', alias: 'persisted-alias' })
  assert.equal(changed.rows.find(row => row.id === viewer.id).alias, 'persisted-alias')
  const restarted = createTeamRoster({ ...options, persistence: openTeamPersistence(temp.open(), org) })
  const reloaded = await restarted.read({})
  assert.equal(reloaded.rows.find(row => row.id === viewer.id).alias, 'persisted-alias')
  const writer = openTeamPersistence(temp.open(), org)
  const prior = writer.load(mapOf([viewer]), catalog(options.teams))
  const entry = prior.overlays.get(viewer.id)
  assert.ok(entry.aliasRevision)
  entry.alias = 'independent-edit'
  writer.commit(prior.revision, prior.overlays, { action: 'edit', status: 200 })
  await assert.rejects(restarted.change({}, { organizationId: org, principalId: admin.id, scopeRevision,
    version: reloaded.version, memberId: viewer.id, action: 'edit', alias: 'stale-edit' }), { status: 409 })
  const fresh = await restarted.read({})
  assert.notEqual(fresh.version, reloaded.version)
  assert.equal(fresh.rows.find(row => row.id === viewer.id).alias, 'independent-edit')
  const brokenLoad = { organizationId: org, load() { throw new Error('private detail') } }
  await assert.rejects(createTeamRoster({ ...options, persistence: brokenLoad }).read({}),
    error => error?.status === 409 && !String(error?.message).includes('private detail'))
  const brokenCommit = { organizationId: org, load: (...args) => persistence.load(...args),
    commit() { throw new Error('private detail') } }
  const failing = createTeamRoster({ ...options, persistence: brokenCommit })
  const current = await failing.read({})
  await assert.rejects(failing.change({}, { organizationId: org, principalId: admin.id, scopeRevision,
    version: current.version, memberId: viewer.id, action: 'edit', alias: 'rejected-alias' }),
  error => error?.status === 409 && !String(error?.message).includes('private detail'))
})
