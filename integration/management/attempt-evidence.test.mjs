import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { createAttemptEvidence } from './registry/attempt-evidence.mjs'

const operationId = '11111111-1111-4111-8111-111111111111'
const otherOperationId = '22222222-2222-4222-8222-222222222222'
const unavailable = { status: 503, code: 'unavailable' }
const iso = milliseconds => new Date(Date.UTC(2026, 0, 1) + milliseconds).toISOString()

function lease(attempt, state, startedAt = null) {
  return {
    operation_id: operationId,
    attempt,
    state,
    claimed_at: iso((attempt - 1) * 100),
    expires_at: iso(attempt * 100),
    started_at: startedAt === null ? null : iso(startedAt),
  }
}

function fixture(t, audits, finishedAt = null) {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  db.exec(`
    CREATE TABLE report_lease_audit (
      ordinal INTEGER PRIMARY KEY,
      operation_id TEXT NOT NULL,
      attempt INTEGER NOT NULL,
      state TEXT NOT NULL,
      recorded_at TEXT NOT NULL
    ) STRICT
  `)
  const insert = db.prepare(`
    INSERT INTO report_lease_audit (operation_id, attempt, state, recorded_at)
    VALUES (?, ?, ?, ?)
  `)
  insert.run(otherOperationId, 1, 'leased', iso(0))
  for (const [attempt, state, recordedAt] of audits) {
    insert.run(operationId, attempt, state, recordedAt)
  }
  const check = createAttemptEvidence(db)
  const watch = { operation_id: operationId, finished_at: finishedAt }
  return rows => check(watch, rows)
}

const claimed = [1, 'leased', iso(0)]
const started = [1, 'started', iso(20)]
const expired = [1, 'expired', iso(100)]
const received = [1, 'received', iso(30)]

for (const [name, row, audits, finishedAt] of [
  ['leased', lease(1, 'leased'), [claimed]],
  ['started', lease(1, 'started', 20), [claimed, started]],
  ['expired', lease(1, 'expired'), [claimed, expired]],
  ['closed', lease(1, 'closed'), [claimed, [1, 'closed', iso(25)]], iso(25)],
  ['received', lease(1, 'received', 20), [claimed, started, received], iso(30)],
  ['checking directly with clock reversal', lease(1, 'checking'), [claimed, [1, 'checking', iso(-1)]]],
  ['checking after expiry with clock reversal', lease(1, 'checking'), [claimed, expired, [1, 'checking', iso(90)]]],
  ['checking after start with clock reversal', lease(1, 'checking', 20), [claimed, started, [1, 'checking', iso(10)]]],
]) {
  test(`attempt evidence accepts ${name}`, t => {
    assert.equal(fixture(t, audits, finishedAt)([row]), undefined)
  })
}

const threeAttempts = [lease(1, 'expired'), lease(2, 'expired'), lease(3, 'received', 220)]
const threeAttemptAudits = [
  claimed, expired, [2, 'leased', iso(100)], [2, 'expired', iso(200)],
  [3, 'leased', iso(200)], [3, 'started', iso(220)], [3, 'received', iso(230)],
]

test('attempt evidence accepts three attempts when each next claim equals the prior expiration audit time', t => {
  assert.equal(fixture(t, threeAttemptAudits, iso(230))(threeAttempts), undefined)
})

test('attempt evidence rejects a prior expiration audit after the next claim', t => {
  const audits = threeAttemptAudits.map((audit, index) => index === 3 ? [2, 'expired', iso(201)] : audit)
  const check = fixture(t, audits, iso(230))
  assert.throws(() => check(threeAttempts), unavailable)
})

test('attempt evidence scopes empty history to the requested operation', t => {
  assert.equal(fixture(t, [])([]), undefined)
  const check = fixture(t, [claimed])
  assert.throws(() => check([]), unavailable)
})

for (const [name, row, audits, finishedAt] of [
  ['missing claim', lease(1, 'started', 20), [started]],
  ['missing start', lease(1, 'received', 20), [claimed, received], iso(30)],
  ['missing terminal audit', lease(1, 'expired'), [claimed]],
  ['duplicate audit', lease(1, 'leased'), [claimed, claimed]],
  ['start before claim in ordinal order', lease(1, 'started', 20), [started, claimed]],
  ['mismatched claim time', lease(1, 'leased'), [[1, 'leased', iso(1)]]],
  ['mismatched start time', lease(1, 'started', 20), [claimed, [1, 'started', iso(21)]]],
  ['noncanonical audit time', lease(1, 'closed'), [claimed, [1, 'closed', '2026-01-01T00:00:00Z']]],
  ['impossible audit date', lease(1, 'checking'), [claimed, [1, 'checking', '2026-02-30T00:00:00.000Z']]],
  ['early expiration audit', lease(1, 'expired'), [claimed, [1, 'expired', iso(99)]]],
  ['mismatched receipt time', lease(1, 'received', 20), [claimed, started, received], iso(31)],
  ['wrong attempt number', lease(1, 'leased'), [[2, 'leased', iso(0)]]],
  ['out-of-range SQLite attempt number', lease(1, 'leased'), [[9007199254740993n, 'leased', iso(0)]]],
  ['wrong terminal state', lease(1, 'closed'), [claimed, expired]],
  ['eleven audit rows', lease(1, 'leased'), Array.from({ length: 11 }, () => claimed)],
]) {
  test(`attempt evidence rejects ${name}`, t => {
    const check = fixture(t, audits, finishedAt)
    assert.throws(() => check([row]), unavailable)
  })
}
