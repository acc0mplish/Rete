import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { reconcileReportLease, reportLeaseDeadline } from './registry/report-lease.mjs'
import { createRetryLeaseCheck } from './registry/retry-lease.mjs'

const at = seconds => new Date(Date.UTC(2026, 0, 1) + seconds * 1000).toISOString()
const baselineSequence = 2
const parent = {
  watch_id: '11111111-1111-4111-8111-111111111111',
  id: 'pc1',
  generation: 1,
  binding: '22222222-2222-4222-8222-222222222222',
  started_at: at(0),
  expires_at: at(170),
}

function fixture(t, states) {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  reconcileReportLease(db)
  const lease = db.prepare(`
    INSERT INTO report_lease (operation_id, attempt, id, generation, binding, request_id,
      sequence, state, claimed_at, started_at, expires_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)
  `)
  const audit = db.prepare(`
    INSERT INTO report_lease_audit (operation_id, attempt, state, recorded_at) VALUES (?, ?, ?, ?)
  `)
  states.forEach((state, index) => {
    const attempt = index + 1
    const claimedAt = at(index * 65)
    const expiresAt = reportLeaseDeadline(claimedAt, parent)
    lease.run(parent.watch_id, attempt, parent.id, parent.generation, parent.binding,
      `33333333-3333-4333-8333-33333333333${attempt}`, baselineSequence + attempt, state, claimedAt, expiresAt)
    audit.run(parent.watch_id, attempt, 'leased', claimedAt)
    audit.run(parent.watch_id, attempt, state, state === 'expired' ? expiresAt : claimedAt)
  })
  const checkLease = createRetryLeaseCheck(db)
  return {
    db,
    check: (row, finishedAt, baseline = baselineSequence) => checkLease(row, parent.expires_at, finishedAt, baseline),
  }
}

for (const count of [0, 1, 2, 3]) {
  for (const final of count === 0 ? ['none'] : ['closed', 'expired']) {
    test(`retry accepts ${count} lease attempts ending in ${final}`, t => {
      const states = Array.from({ length: count }, (_, index) => index === count - 1 ? final : 'expired')
      const { check } = fixture(t, states)
      assert.doesNotThrow(() => check(parent, parent.expires_at))
    })
  }
}

test('retry rejects first claim before parent start', t => {
  const { check } = fixture(t, ['expired', 'closed'])
  assert.throws(() => check({ ...parent, started_at: at(1) }, parent.expires_at),
    { status: 409, code: 'stale-watch-batch' })
})

test('retry accepts distinct attempts with the same sequence above baseline', t => {
  const { db, check } = fixture(t, ['expired', 'closed'])
  db.prepare('UPDATE report_lease SET sequence = ? WHERE attempt = 2').run(baselineSequence + 1)
  assert.doesNotThrow(() => check(parent, parent.expires_at))
})

test('retry rejects a claim after early cancellation but allows equality', t => {
  const { check } = fixture(t, ['expired', 'closed'])
  assert.throws(() => check(parent, at(64)), { status: 409, code: 'stale-watch-batch' })
  assert.doesNotThrow(() => check(parent, at(65)))
})

test('retry bounds expired deadlines by parent finish but allows delayed settlement', t => {
  const { db, check } = fixture(t, ['expired'])
  db.prepare('UPDATE report_lease_audit SET recorded_at = ? WHERE ordinal = 2').run(at(70))
  assert.throws(() => check(parent, at(59)), { status: 409, code: 'stale-watch-batch' })
  assert.doesNotThrow(() => check(parent, at(60)))
})

test('retry rejects invalid parent finish even without leases', t => {
  const { check } = fixture(t, [])
  for (const finish of [null, 'invalid', at(-1), at(171)]) {
    assert.throws(() => check(parent, finish), { status: 409, code: 'stale-watch-batch' })
  }
})

test('retry requires a nonnegative safe integer baseline even without leases', t => {
  const { db, check } = fixture(t, [])
  assert.doesNotThrow(() => check(parent, parent.expires_at, 0))
  for (const baseline of [null, -1, 0.5, '2', Number.MAX_SAFE_INTEGER + 1]) {
    assert.throws(() => check(parent, parent.expires_at, baseline), { status: 409, code: 'stale-watch-batch' })
  }
  const checkLease = createRetryLeaseCheck(db)
  assert.throws(() => checkLease(parent, parent.expires_at, parent.expires_at),
    { status: 409, code: 'stale-watch-batch' })
})

const corruptions = [
  ['leases only', 'DELETE FROM report_lease_audit'],
  ['audits only', 'DELETE FROM report_lease'],
  ['attempt missing', 'DELETE FROM report_lease WHERE attempt = 1; DELETE FROM report_lease_audit WHERE attempt = 1'],
  ['final audit missing', 'DELETE FROM report_lease_audit WHERE ordinal = 4'],
  ['extra audit', "INSERT INTO report_lease_audit SELECT NULL, operation_id, attempt, state, recorded_at FROM report_lease_audit WHERE ordinal = 4"],
  ['audit order reversed', 'UPDATE report_lease_audit SET ordinal = -ordinal WHERE attempt = 2'],
  ['device mismatch', "UPDATE report_lease SET id = 'pc2' WHERE attempt = 2"],
  ['generation mismatch', 'UPDATE report_lease SET generation = 2 WHERE attempt = 2'],
  ['binding mismatch', "UPDATE report_lease SET binding = 'other' WHERE attempt = 2"],
  ['malformed request ID', "UPDATE report_lease SET request_id = 'invalid' WHERE attempt = 1"],
  ['non-v4 request ID', "UPDATE report_lease SET request_id = '33333333-3333-1333-8333-333333333332' WHERE attempt = 2"],
  ['zero sequence', 'UPDATE report_lease SET sequence = 0 WHERE attempt = 2'],
  ['positive sequence below baseline', 'UPDATE report_lease SET sequence = ? WHERE attempt = 1', baselineSequence - 1],
  ['sequence equal to baseline', 'UPDATE report_lease SET sequence = ? WHERE attempt = 2', baselineSequence],
  ['unsafe sequence', 'UPDATE report_lease SET sequence = 9007199254740992 WHERE attempt = 2'],
  ['start recorded', 'UPDATE report_lease SET started_at = claimed_at WHERE attempt = 2'],
  ['checking state', "UPDATE report_lease SET state = 'checking' WHERE attempt = 2; UPDATE report_lease_audit SET state = 'checking' WHERE ordinal = 4"],
  ['audit state mismatch', "UPDATE report_lease_audit SET state = 'expired' WHERE ordinal = 4"],
  ['nonfinal close', "UPDATE report_lease SET state = 'closed' WHERE attempt = 1; UPDATE report_lease_audit SET state = 'closed' WHERE ordinal = 2"],
  ['lease audit time mismatch', 'UPDATE report_lease_audit SET recorded_at = ? WHERE ordinal = 3', at(66)],
  ['terminal audit before claim', 'UPDATE report_lease_audit SET recorded_at = ? WHERE ordinal = 4', at(64)],
  ['terminal audit after now', 'UPDATE report_lease_audit SET recorded_at = ? WHERE ordinal = 4', at(171)],
  ['expiry audit before deadline', 'UPDATE report_lease_audit SET recorded_at = ? WHERE ordinal = 2', at(59)],
  ['claim before previous expiry audit', 'UPDATE report_lease_audit SET recorded_at = ? WHERE ordinal = 2', at(66)],
  ['deadline mismatch', 'UPDATE report_lease SET expires_at = ? WHERE attempt = 2', at(126)],
  ['claim at capped deadline', `
    UPDATE report_lease SET claimed_at = '${at(170)}', expires_at = '${at(170)}' WHERE attempt = 2;
    UPDATE report_lease_audit SET recorded_at = '${at(170)}' WHERE attempt = 2
  `],
  ['noncanonical terminal time', 'UPDATE report_lease_audit SET recorded_at = ? WHERE ordinal = 4', '2026-01-01T00:01:05Z'],
  ['noncanonical claim time', `
    UPDATE report_lease SET claimed_at = '2026-01-01T00:00:00Z' WHERE attempt = 1;
    UPDATE report_lease_audit SET recorded_at = '2026-01-01T00:00:00Z' WHERE ordinal = 1
  `],
]

for (const [name, sql, value] of corruptions) {
  test(`retry rejects ${name}`, t => {
    const { db, check } = fixture(t, ['expired', 'closed'])
    assert.doesNotThrow(() => check(parent, parent.expires_at))
    if (value === undefined) db.exec(sql)
    else db.prepare(sql).run(value)
    assert.throws(() => check(parent, parent.expires_at), { status: 409, code: 'stale-watch-batch' })
  })
}
