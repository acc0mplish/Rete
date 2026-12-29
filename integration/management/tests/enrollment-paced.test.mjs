import assert from 'node:assert/strict'
import test from 'node:test'
import { maxAttemptsInMinute, nextCheckAt } from './enrollment-paced.mjs'
import { insideWallWindow, verifiedReceipt } from './enrollment-paced-receipts.mjs'

test('100 scheduled checks and a replay fit the rolling budget with jitter margin', () => {
  const times = [0]
  for (let index = 1; index <= 100; index++) {
    times.push(nextCheckAt(times.at(-1) + index % 13))
  }
  assert.equal(maxAttemptsInMinute(times), 5)
  assert.ok(times[5] - times[0] >= 61_500)
  assert.ok(times.at(-1) >= 20 * 60_000 && times.at(-1) <= 21 * 60_000)
})

test('rolling window catches phase-boundary bursts and rejects invalid observations', () => {
  assert.equal(maxAttemptsInMinute([]), 0)
  assert.equal(maxAttemptsInMinute([0, 59_999, 60_000, 60_001, 60_002, 60_003, 60_004]), 6)
  assert.equal(maxAttemptsInMinute([0, 0, 0, 0, 0, 60_000]), 5)
  for (const invalid of [[1, 0], [-1], [NaN], [1.5]]) {
    assert.throws(() => maxAttemptsInMinute(invalid), /^Error: attempt-clock$/)
  }
})

test('receipt evidence agrees with independent storage, lineage and real call bounds', () => {
  const now = 1_800_000_000_000
  const receivedAt = new Date(now).toISOString()
  const receipt = { generation: 2, sequence: 1, receivedAt }
  const entry = { device: { generation: 2 }, report: { sequence: 1 } }
  const verify = (actual, persisted, before = now - 2, after = now + 3, deadline = now + 4) =>
    verifiedReceipt(actual, persisted, entry, before, after, deadline)

  assert.equal(verify(receipt, { ...receipt }), true)
  assert.equal(verify(receipt, null), false)
  assert.equal(verify(receipt, { ...receipt, sequence: 2 }), false)
  const previous = { ...receipt, generation: 1 }
  assert.equal(verify(previous, previous), false)
  assert.equal(verify(receipt, receipt, now + 1), false)
  assert.equal(verify(receipt, receipt, now - 2, now - 1), false)
  assert.equal(verify(receipt, receipt, now - 2, now + 3, now - 1), false)
  assert.equal(insideWallWindow('invalid', now - 2, now + 3), false)
})
