import assert from 'node:assert/strict'
import test from 'node:test'
import {
  admin, confirmation, device, noticeFixture, review, summary, unavailable,
} from './relay-notices-fixture.mjs'

function sameClockRequests(t) {
  const [a, b] = [device(1), device(2)]
  const f = noticeFixture(t, [a, b])
  f.report(a, 1)
  const [initial] = f.read().items
  f.ack(admin, review(initial))
  f.report(b, 1)
  const [current] = f.read().items
  assert.equal(current.pool, initial.pool)
  assert.notEqual(current.revision, initial.revision)
  assert.deepEqual(current, summary(current, 2, 1))
  f.ack(admin, review(current))

  const audit = f.rows('relay_notice_ack_audit')
  const acks = f.rows('relay_notice_ack')
  assert.deepEqual(audit.map(row => row.revision), [initial.revision, current.revision])
  assert.equal(audit[0].recorded_at, audit[1].recorded_at)
  assert.deepEqual(audit.map(row => JSON.parse(row.episode_ids)), acks.map(row => [row.episode_id]))
  f.restart()
  assert.deepEqual(f.read().items, [summary(current, 2, 0)])
  assert.deepEqual(f.ack(admin, review(current)), confirmation(f, admin, current))
  assert.deepEqual(f.rows('relay_notice_ack_audit'), audit)
  assert.deepEqual(f.rows('relay_notice_ack'), acks)
  return { f, current, audit }
}

function rejectCorruption(f, current) {
  assert.throws(() => f.read(), unavailable)
  assert.throws(() => f.page(admin, current), unavailable)
  assert.throws(() => f.ack(admin, review(current)), unavailable)
  assert.throws(() => f.restart(), unavailable)
}

test('same-clock confirmations reject swapped episode lists with unchanged revisions', t => {
  const { f, current, audit: [first, second] } = sameClockRequests(t)
  const swap = f.db.prepare(`
    UPDATE relay_notice_ack_audit SET episode_ids = CASE revision WHEN ? THEN ? ELSE ? END
  `)
  assert.equal(swap.run(first.revision, second.episode_ids, first.episode_ids).changes, 2)
  rejectCorruption(f, current)
})

test('duplicate confirmation keys fail even when each episode matches its audit revision', t => {
  const { f, current, audit: [first, second] } = sameClockRequests(t)
  for (const table of ['relay_notice_ack', 'relay_notice_ack_audit']) {
    const duplicate = f.db.prepare(`UPDATE ${table} SET revision = ? WHERE revision = ?`)
    assert.equal(duplicate.run(first.revision, second.revision).changes, 1)
  }
  rejectCorruption(f, current)
})
