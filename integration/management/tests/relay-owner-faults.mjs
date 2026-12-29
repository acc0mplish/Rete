import assert from 'node:assert/strict'
import test from 'node:test'
import {
  admin, assignBody, changeAudit, device, expectOwners, otherAdmin, owned,
  ownerFixture, ownerState, readAudit, setOwnerClock, unavailable,
} from './relay-owners-fixture.mjs'

function assignedPair(t) {
  setOwnerClock(t)
  const fleet = [device(1), device(2)]
  const f = ownerFixture(t, fleet)
  for (const target of fleet) f.report(target, 1)
  const [group] = f.notices()
  assert.equal(group.affected, 2)
  const assigned = expectOwners(f, f.post(assignBody(f.read(group), admin.id)), group, 0, owned(admin, 2))
  return { f, group, assigned }
}

for (const [table, where] of [
  [ownerState, ' WHERE episode_id = (SELECT MIN(episode_id) FROM relay_owner_state)'],
  [changeAudit, ''],
  [readAudit, ''],
]) {
  for (const [label, sql] of [
    ['row deletion', `DELETE FROM ${table}${where}`],
    ['pool mutation', `UPDATE ${table} SET pool = 21${where}`],
  ]) {
    test(`stored ${table} ${label} blocks successful owner reads after restart`, t => {
      const { f, group } = assignedPair(t)
      assert.equal(f.db.prepare(sql).run().changes, 1)
      const corrupted = f.snapshot()
      assert.throws(() => {
        f.restart()
        f.read(group)
      }, unavailable)
      assert.deepEqual(f.snapshot(), corrupted)
    })
  }
}

test('loss of all four owner tables fails closed without reinitialization on restart', t => {
  const { f, group } = assignedPair(t)
  expectOwners(f, f.read(group), group, 0, owned(admin, 2))
  assert.equal(f.rows(changeAudit).length, 1)
  assert.equal(f.rows(readAudit).length, 2)
  f.db.exec(`
    DROP TABLE ${ownerState};
    DROP TABLE ${changeAudit};
    DROP TABLE ${readAudit};
    DROP TABLE relay_owner_anchor;
  `)
  assert.throws(() => {
    f.restart()
    f.read(group)
  }, unavailable)
  assert.deepEqual(f.db.prepare(`SELECT name FROM sqlite_schema
    WHERE type = 'table' AND lower(name) GLOB 'relay_owner_*'`).all(), [])
})

test('replacing one state episode ID with an unrelated live episode fails closed', t => {
  setOwnerClock(t)
  const fleet = [device(1), device(2), device(3, 21)]
  const f = ownerFixture(t, fleet)
  for (const target of fleet) f.report(target, 1)
  const [group] = f.notices()
  const assigned = f.post(assignBody(f.read(group), admin.id))
  const unrelated = f.db.prepare(`SELECT episode_id FROM relay_episode
    WHERE episode_id NOT IN (SELECT episode_id FROM ${ownerState})`).get()
  assert.ok(unrelated)
  assert.equal(f.db.prepare(`UPDATE ${ownerState} SET episode_id = ?
    WHERE episode_id = (SELECT MIN(episode_id) FROM ${ownerState})`).run(unrelated.episode_id).changes, 1)
  const corrupted = f.snapshot()
  assert.throws(() => f.read(group), unavailable)
  assert.throws(() => f.post(assignBody(assigned, otherAdmin.id)), unavailable)
  assert.deepEqual(f.snapshot(), corrupted)
})

for (const [label, install, remove] of [
  ['one ignored episode write', episodeId => [
    ['INSERT', 'NEW'], ['UPDATE', 'OLD'], ['DELETE', 'OLD'],
  ].map(([operation, row]) => `CREATE TRIGGER owner_skip_${operation}
    BEFORE ${operation} ON ${ownerState} WHEN ${row}.episode_id = '${episodeId}'
    BEGIN SELECT RAISE(IGNORE); END;`).join('\n'),
  'DROP TRIGGER owner_skip_INSERT; DROP TRIGGER owner_skip_UPDATE; DROP TRIGGER owner_skip_DELETE;'],
  ['deferred foreign key COMMIT failure', () => `
    CREATE TABLE owner_fault_parent (id INTEGER PRIMARY KEY);
    CREATE TABLE owner_fault_child (
      parent_id INTEGER REFERENCES owner_fault_parent(id) DEFERRABLE INITIALLY DEFERRED
    );
    CREATE TRIGGER owner_commit_fault AFTER INSERT ON ${changeAudit}
    BEGIN INSERT INTO owner_fault_child VALUES (1); END;`,
  'DROP TRIGGER owner_commit_fault; DROP TABLE owner_fault_child; DROP TABLE owner_fault_parent;'],
]) {
  test(`${label} preserves the last committed assignment across restart`, t => {
    const { f, group, assigned } = assignedPair(t)
    const before = f.snapshot()
    const [episode] = before[0]
    assert.equal(before[0].length, 2)
    assert.match(episode.episode_id, /^[0-9a-f-]{36}$/)
    f.db.exec(install(episode.episode_id))
    const request = assignBody(assigned, otherAdmin.id)
    assert.throws(() => f.post(request), unavailable)
    assert.deepEqual(f.snapshot(), before)
    if (label === 'deferred foreign key COMMIT failure') {
      assert.deepEqual(f.rows('owner_fault_child'), [])
    }
    f.db.exec(remove)
    f.restart()
    const current = expectOwners(f, f.read(group), group, 0, owned(admin, 2))
    assert.equal(current.assignmentRevision, assigned.assignmentRevision)
    assert.deepEqual(f.snapshot().slice(0, 2), before.slice(0, 2))
    expectOwners(f, f.post(request), group, 0, owned(otherAdmin, 2))
    assert.equal(f.rows(changeAudit).length, 2)
  })
}
