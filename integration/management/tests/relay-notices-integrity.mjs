import assert from 'node:assert/strict'
import test from 'node:test'
import { actorHash } from '../registry/receipts.mjs'
import {
  admin, confirmation, detail, device, iso, noticeFixture, otherAdmin, review, start, summary, unavailable,
} from './relay-notices-fixture.mjs'

const reads = 'relay_notice_read_audit'
const acks = 'relay_notice_ack'
const audit = 'relay_notice_ack_audit'
const snapshot = f => [f.rows(reads), f.rows(acks), f.rows(audit)]
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/

test('confirmation records only newly affected episodes and is idempotent across restart', t => {
  const [first, added] = [device(1), device(2)]
  const f = noticeFixture(t, [first, added])
  assert.deepEqual(f.read().items, [])
  f.report(first, 1)
  const [initial] = f.read().items
  const ack = (member, group) => {
    assert.deepEqual(f.ack(member, review(group)), confirmation(f, member, group))
  }
  ack(admin, initial)
  const confirmed = snapshot(f)
  ack(admin, initial)
  assert.deepEqual(snapshot(f), confirmed)

  f.at(5)
  f.report(added, 1)
  const [group] = f.read().items
  assert.notEqual(group.revision, initial.revision)
  assert.deepEqual(group, summary(group, 2, 1, start + 5))
  assert.deepEqual(f.page(admin, group), {
    scopeRevision: f.scope(), asOf: iso(start + 5), ...review(group),
    affected: 2, unread: 1, offset: 0,
    items: [detail(first, true), detail(added, false, 'failed', start + 5)],
  })
  assert.deepEqual(f.read(otherAdmin).items, [summary(group, 2, 2, start + 5)])
  ack(admin, group)
  ack(otherAdmin, group)
  const beforeRestart = snapshot(f)
  f.restart()
  ack(admin, group)
  ack(otherAdmin, group)
  assert.deepEqual(snapshot(f), beforeRestart)
  for (const member of [admin, otherAdmin]) {
    assert.equal(f.page(member, group).unread, 0)
  }

  const [readRows, ackRows, auditRows] = snapshot(f)
  assert.equal(readRows.length, 7)
  assert.deepEqual(ackRows.map(({ actor_hash, organization_id, pool, recorded_at }) => ({
    actor_hash, organization_id, pool, recorded_at,
  })), [[admin, start], [admin, start + 5], [otherAdmin, start + 5], [otherAdmin, start + 5]].map(
    ([member, time]) => ({ actor_hash: actorHash(member), organization_id: 'org', pool: 20, recorded_at: iso(time) }),
  ))
  for (const row of ackRows) assert.match(row.episode_id, uuid)
  assert.notEqual(ackRows[0].episode_id, ackRows[1].episode_id)
  assert.deepEqual(ackRows.slice(0, 2).map(row => row.episode_id).sort(), ackRows.slice(2).map(row => row.episode_id).sort())
  assert.deepEqual(auditRows.map(row => [
    row.actor_hash, row.organization_id, row.pool, row.revision, row.recorded_at, row.ack_count,
  ]), [
    [actorHash(admin), 'org', 20, initial.revision, iso(start), 1],
    [actorHash(admin), 'org', 20, group.revision, iso(start + 5), 1],
    [actorHash(otherAdmin), 'org', 20, group.revision, iso(start + 5), 2],
  ])
  const raw = new Set([first.id, added.id, first.fingerprint, added.fingerprint,
    admin.id, admin.subject, otherAdmin.id, otherAdmin.subject, admin.issuer])
  for (const row of [...readRows, ...ackRows, ...auditRows]) {
    for (const value of Object.values(row)) assert.equal(raw.has(value), false)
  }
})

for (const table of [reads, acks, audit]) {
  for (const [kind, trigger] of [
    ['ignored write', ['BEFORE', 'SELECT RAISE(IGNORE)']],
    ['database error', ['AFTER', "SELECT RAISE(FAIL, 'fixture write failure')"]],
    ['changed stored actor', ['AFTER', `UPDATE ${table} SET actor_hash = '${'0'.repeat(64)}' WHERE actor_hash = NEW.actor_hash`]],
  ]) {
    test(`relay notices roll back ${kind} in ${table}`, t => {
      const fleet = [device(1), device(2)]
      const f = noticeFixture(t, fleet)
      for (const target of fleet) f.report(target, 1)
      const [group] = f.read().items
      const before = snapshot(f)
      const [phase, statement] = trigger
      f.db.exec(`CREATE TRIGGER broken_notice_write ${phase} INSERT ON ${table} BEGIN ${statement}; END`)
      if (table === reads) {
        assert.throws(() => f.read(), unavailable)
        assert.throws(() => f.page(admin, group), unavailable)
      } else {
        assert.throws(() => f.ack(admin, review(group)), unavailable)
      }
      assert.deepEqual(snapshot(f), before)
      f.db.exec('DROP TRIGGER broken_notice_write')
      assert.deepEqual(f.read().items, [group])
      assert.deepEqual(f.ack(admin, review(group)), confirmation(f, admin, group))
      assert.equal(f.rows(acks).length, 2)
      assert.equal(f.rows(audit).length, 1)
      assert.equal(f.page(admin, group).unread, 0)
    })
  }
}

for (const [label, mutation, remaining] of [
  ['acknowledgement omission', `DELETE FROM ${acks} WHERE actor_hash = ?`, 2],
  ['same-count episode substitution', `UPDATE ${acks} SET episode_id = ? WHERE actor_hash = ?`, 3],
]) {
  test(`relay notices reject ${label} during reads and after restart`, t => {
    const fleet = [device(1), device(2)]
    const f = noticeFixture(t, fleet)
    f.report(fleet[0], 1)
    f.ack(admin, review(f.read().items[0]))
    f.report(fleet[1], 1)
    const [group] = f.read().items
    f.ack(otherAdmin, review(group))
    const [first, second] = f.rows(acks).filter(row => row.actor_hash === actorHash(otherAdmin))
    const original = f.rows(acks).find(row => row.actor_hash === actorHash(admin))
    const substitute = first.episode_id === original.episode_id ? second.episode_id : first.episode_id
    const args = remaining === 3 ? [substitute, actorHash(admin)] : [actorHash(admin)]
    assert.equal(f.db.prepare(mutation).run(...args).changes, 1)
    assert.equal(f.rows(acks).length, remaining)
    const corrupted = snapshot(f)
    assert.throws(() => f.read(), unavailable)
    assert.throws(() => f.page(admin, group), unavailable)
    assert.throws(() => f.ack(admin, review(group)), unavailable)
    assert.throws(() => {
      f.restart()
      f.read()
    }, unavailable)
    assert.deepEqual(snapshot(f), corrupted)
  })
}

const dropEpisodes = 'DROP TABLE relay_episode; ALTER TABLE relay_incident_binding DROP COLUMN episode_id;'

test('losing both episode markers with an acknowledgement blocks startup without reissuing a UUID', t => {
  const f = noticeFixture(t)
  f.report(device(1), 1)
  f.ack(admin, review(f.read().items[0]))
  const before = snapshot(f)
  f.db.exec(dropEpisodes)
  assert.throws(() => f.restart(), unavailable)
  assert.deepEqual(snapshot(f), before)
  assert.equal(f.db.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'relay_episode'").get(), undefined)
  assert.equal(f.db.prepare("SELECT 1 FROM pragma_table_info('relay_incident_binding') WHERE name = 'episode_id'").get(), undefined)
})

for (const table of [reads, acks, audit]) {
  test(`startup rejects missing ${table} even with an empty ledger`, t => {
    const f = noticeFixture(t)
    f.db.exec(`DROP TABLE ${table}`)
    assert.throws(() => f.restart(), unavailable)
    assert.equal(f.db.prepare('SELECT 1 FROM sqlite_schema WHERE name = ?').get(table), undefined)
  })
}

test('first introduction migrates a legacy waiting incident and preserves its UUID', t => {
  const target = device(1)
  const f = noticeFixture(t, [target])
  f.report(target, 1)
  const legacy = f.db.prepare('SELECT * FROM relay_incident').get()
  f.db.exec(`${dropEpisodes} DROP TABLE ${reads}; DROP TABLE ${acks}; DROP TABLE ${audit};`)
  f.restart()
  assert.deepEqual(f.db.prepare('SELECT * FROM relay_incident').get(), legacy)
  const [group] = f.read().items
  assert.deepEqual(f.page(admin, group).items, [detail(target)])
  f.ack(admin, review(group))
  const [record] = f.rows(acks)
  assert.match(record.episode_id, uuid)
  f.restart()
  assert.deepEqual(f.read().items, [summary(group, 1, 0)])
  assert.deepEqual(f.rows(acks), [record])
})

test('a lost live episode UUID is never replaced by a fresh acknowledgement target', t => {
  const f = noticeFixture(t)
  f.report(device(1), 1)
  const [group] = f.read().items
  f.ack(admin, review(group))
  const [{ episode_id }] = f.rows(acks)
  const { binding } = f.db.prepare('SELECT binding FROM relay_episode WHERE episode_id = ?').get(episode_id)
  assert.equal(f.db.prepare('DELETE FROM relay_episode WHERE binding = ?').run(binding).changes, 1)
  const corrupted = snapshot(f)
  assert.throws(() => f.read(), unavailable)
  assert.throws(() => f.page(admin, group), unavailable)
  assert.throws(() => f.ack(admin, review(group)), unavailable)
  assert.throws(() => f.restart(), unavailable)
  assert.deepEqual(snapshot(f), corrupted)
  assert.equal(f.db.prepare('SELECT episode_id FROM relay_episode WHERE binding = ?').get(binding), undefined)
  f.db.prepare('INSERT INTO relay_episode (binding, episode_id) VALUES (?, ?)').run(binding, episode_id)
  f.restart()
  assert.deepEqual(f.read().items, [summary(group, 1, 0)])
  assert.deepEqual(f.rows(acks), corrupted[1])
})
