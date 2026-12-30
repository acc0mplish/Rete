import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { openTeamPersistence } from './database.mjs'

const organizationId = 'synthetic-org'
const accountId = 'synthetic-viewer'
const teamId = 'synthetic-team'
const identity = {
  issuer: 'https://issuer.synthetic.invalid',
  subject: 'raw-synthetic-subject',
  source: 'raw-synthetic-source',
  revision: 'raw-synthetic-identity-revision',
}
const cookie = 'session=raw-synthetic-cookie'
const members = new Map([[accountId, {
  ...identity, id: accountId, organizationId, enabled: true, role: 'viewer',
  sites: ['synthetic-site'], groups: ['synthetic-group'],
}]])
const catalog = new Map([[teamId, {
  id: teamId, siteId: 'synthetic-site', groupId: 'synthetic-group',
}]])
const unavailable = { message: 'team-persistence-unavailable' }

function fixture(t, filename = ':memory:') {
  const db = new DatabaseSync(filename)
  t.after(() => { if (db.isOpen) db.close() })
  const persistence = openTeamPersistence(db, organizationId)
  const initial = persistence.load(members, catalog)
  const overlays = new Map([[accountId, { ...identity, teamId, alias: 'Before', cookie }]])
  assert.equal(persistence.commit(initial.revision, overlays, { action: 'assign', status: 200, ...identity, cookie }), 1)
  return { db, persistence }
}

function readback(db) {
  return {
    state: db.prepare('SELECT * FROM main.team_roster_state').all(),
    overlays: db.prepare('SELECT account_id, CAST(payload AS TEXT) AS payload FROM main.team_roster_overlays ORDER BY account_id').all(),
    audit: db.prepare('SELECT * FROM main.team_roster_audit ORDER BY revision').all(),
  }
}

test('SQLite abort at audit INSERT rolls back staged revision and overlays', t => {
  const { db, persistence } = fixture(t)
  const before = readback(db)
  const { revision, overlays } = persistence.load(members, catalog)
  overlays.get(accountId).alias = 'After'
  const event = { action: 'edit', status: 200, ...identity, cookie }
  const reached = []
  db.function('observe_audit_insert', (revision, count, payload, auditRevision) => {
    reached.push({ revision, count, alias: JSON.parse(payload)[2], auditRevision })
    return null
  })
  // The TEMP trigger keeps main's schema intact and invokes SQLite's ABORT
  // only after capturing the writes staged by the real commit.
  db.exec(`
    CREATE TEMP TRIGGER fail_audit_insert BEFORE INSERT ON main.team_roster_audit
    BEGIN
      SELECT observe_audit_insert(state.revision, state.audit_count, CAST(overlay.payload AS TEXT), NEW.revision)
      FROM main.team_roster_state AS state CROSS JOIN main.team_roster_overlays AS overlay;
      SELECT RAISE(ABORT, 'synthetic audit INSERT failure');
    END
  `)
  assert.throws(() => persistence.commit(revision, overlays, event), unavailable)
  assert.deepEqual(reached, [{ revision: 2, count: 2, alias: 'After', auditRevision: 2 }])
  assert.equal(db.isTransaction, false)
  assert.deepEqual(readback(db), before)

  db.exec('DROP TRIGGER temp.fail_audit_insert')
  const reopened = openTeamPersistence(db, organizationId)
  const restored = reopened.load(members, catalog)
  assert.equal(restored.revision, 1)
  assert.equal(restored.overlays.get(accountId).alias, 'Before')
  assert.equal(persistence.commit(revision, overlays, event), 2)
  const committed = readback(db)
  assert.equal(committed.state[0].revision, 2)
  assert.equal(committed.state[0].audit_count, 2)
  assert.equal(JSON.parse(committed.overlays[0].payload)[2], 'After')
  assert.deepEqual(committed.audit.map(row => ({ ...row })), [
    { revision: 1, action: 'assign', status: 200 },
    { revision: 2, action: 'edit', status: 200 },
  ])
  for (const secret of [...Object.values(identity), cookie, cookie.split('=')[1]]) {
    assert.ok(!JSON.stringify(before).includes(secret))
    assert.ok(!JSON.stringify(committed).includes(secret))
  }
})

for (const [name, tamper] of [
  ['invalid overlay payload', "UPDATE main.team_roster_overlays SET payload = X'FF'"],
  ['missing overlay table', 'DROP TABLE main.team_roster_overlays'],
  ['audit count above row count', 'DELETE FROM main.team_roster_audit'],
  ['audit revision ahead of state', 'UPDATE main.team_roster_audit SET revision = 2'],
  ['overlay count below row count', 'UPDATE main.team_roster_state SET overlay_count = 0'],
]) {
  test(`reopen rejects ${name}`, t => {
    const directory = mkdtempSync(join(tmpdir(), 'rete-team-atomicity-'))
    const filename = join(directory, 'roster.sqlite')
    try {
      const { db } = fixture(t, filename)
      db.exec(tamper)
      db.close()
      const reopened = new DatabaseSync(filename)
      try {
        assert.throws(() => openTeamPersistence(reopened, organizationId), unavailable)
        assert.equal(reopened.isTransaction, false)
      } finally {
        reopened.close()
      }
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })
}

test('reopen rejects a valid roster belonging to a different organization', t => {
  const { db } = fixture(t)
  const before = readback(db)
  assert.throws(() => openTeamPersistence(db, 'other-synthetic-org'), unavailable)
  assert.equal(db.isTransaction, false)
  assert.deepEqual(readback(db), before)
})

for (const operation of ['open', 'commit']) {
  test(`${operation} rejects an active caller transaction without ending it`, t => {
    const { db, persistence } = fixture(t)
    const before = readback(db)
    const { revision, overlays } = persistence.load(members, catalog)
    overlays.get(accountId).alias = 'After'
    db.exec('CREATE TABLE caller_work (value TEXT) STRICT')
    db.exec("BEGIN; INSERT INTO caller_work VALUES ('pending')")
    assert.throws(() => {
      if (operation === 'open') openTeamPersistence(db, organizationId)
      else persistence.commit(revision, overlays, { action: 'edit', status: 200 })
    }, unavailable)
    assert.equal(db.isTransaction, true)
    assert.equal(db.prepare('SELECT value FROM caller_work').get().value, 'pending')
    assert.deepEqual(readback(db), before)
    db.exec('ROLLBACK')
    assert.equal(db.prepare('SELECT count(*) AS count FROM caller_work').get().count, 0)
    assert.deepEqual(readback(db), before)
  })
}

for (const [operation, trigger, full] of [
  ['overlay insert', 'BEFORE INSERT ON main.team_roster_overlays', false],
  ['audit insert', 'BEFORE INSERT ON main.team_roster_audit', false],
  ['audit eviction', 'BEFORE DELETE ON main.team_roster_audit', true],
  ['audit insert after eviction', 'BEFORE INSERT ON main.team_roster_audit', true],
]) {
  test(`ignored ${operation} rolls back the entire commit`, t => {
    const { db, persistence } = fixture(t)
    const event = { action: 'edit', status: 200 }
    if (full) {
      db.exec(`
        WITH RECURSIVE seq(n) AS (VALUES(2) UNION ALL SELECT n+1 FROM seq WHERE n<256)
        INSERT INTO team_roster_audit SELECT n, 'edit', 200 FROM seq;
        UPDATE team_roster_state SET revision=256, audit_count=256;
      `)
    }
    const before = readback(db)
    const { revision, overlays } = persistence.load(members, catalog)
    overlays.get(accountId).alias = 'After'
    let hits = 0
    db.function('observe_ignore', () => ++hits)
    db.exec(`CREATE TEMP TRIGGER ignore_write ${trigger}
      BEGIN SELECT observe_ignore(); SELECT RAISE(IGNORE); END`)
    assert.throws(() => persistence.commit(revision, overlays, event), unavailable)
    assert.equal(hits, 1)
    assert.equal(db.isTransaction, false)
    assert.deepEqual(readback(db), before)
    db.exec('DROP TRIGGER temp.ignore_write')
    assert.equal(persistence.commit(revision, overlays, event), revision + 1)
    const expected = before.audit.slice(full ? 1 : 0).map(row => ({ ...row }))
    expected.push({ revision: revision + 1, ...event })
    assert.deepEqual(readback(db).audit.map(row => ({ ...row })), expected)
  })
}

test('same-count audit substitution rolls back valid-looking rows', t => {
  const { db, persistence } = fixture(t)
  const before = readback(db)
  const { revision, overlays } = persistence.load(members, catalog)
  db.exec(`CREATE TEMP TRIGGER substitute AFTER INSERT ON main.team_roster_audit
    BEGIN UPDATE team_roster_audit SET action='edit' WHERE revision=1; END`)
  assert.throws(() => persistence.commit(revision, overlays, { action: 'edit', status: 200 }), unavailable)
  assert.deepEqual(readback(db), before)
})
