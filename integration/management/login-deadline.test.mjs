import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createLoginDeadline } from './login-deadline.mjs'

const wallStart = 1_800_000_000_000
const monotonicStart = 100.5
const durationMs = 300_000
const wallExpiry = wallStart + durationMs
const monotonicExpiry = monotonicStart + durationMs

test('expires at the exact wall-clock deadline while monotonic time is still valid', () => {
  const deadline = createLoginDeadline(wallStart, monotonicStart, durationMs)

  assert.equal(deadline.expires, wallExpiry)
  assert.equal(deadline.active(wallExpiry - 1, monotonicStart), true)
  assert.equal(deadline.active(wallExpiry, monotonicStart), false)
  assert.equal(deadline.active(wallStart, monotonicStart), false)
})

test('preserves fractional monotonic time and expires at the exact boundary with a frozen wall clock', () => {
  const deadline = createLoginDeadline(wallStart, monotonicStart, durationMs)

  assert.equal(deadline.active(wallStart, monotonicExpiry - 0.25), true)
  assert.equal(deadline.active(wallStart, monotonicExpiry), false)
})

test('a wall-clock observation shortens the monotonic deadline even after wall time rolls back', () => {
  const deadline = createLoginDeadline(wallStart, monotonicStart, durationMs)
  const observation = monotonicStart + 10.25
  const shortenedExpiry = observation + 5

  assert.equal(deadline.active(wallExpiry - 5, observation), true)
  assert.equal(deadline.expires, wallExpiry)
  assert.equal(deadline.active(wallStart, shortenedExpiry - 0.25), true)
  assert.equal(deadline.active(wallStart, shortenedExpiry), false)
})

test('monotonic regression after a valid observation permanently invalidates the deadline', () => {
  const deadline = createLoginDeadline(wallStart, monotonicStart, durationMs)

  assert.equal(deadline.active(wallStart, monotonicStart + 1), true)
  assert.equal(deadline.active(wallStart, monotonicStart + 0.75), false)
  assert.equal(deadline.active(wallStart, monotonicStart + 2), false)
})

for (const [label, invalid] of [
  ['NaN', NaN],
  ['positive infinity', Infinity],
  ['negative infinity', -Infinity],
  ['a numeric string', '1800000000000'],
]) {
  test(`permanently rejects ${label} in either clock reading`, () => {
    const invalidWall = createLoginDeadline(wallStart, monotonicStart, durationMs)
    const invalidMonotonic = createLoginDeadline(wallStart, monotonicStart, durationMs)

    assert.equal(invalidWall.active(invalid, monotonicStart), false)
    assert.equal(invalidWall.active(wallStart, monotonicStart), false)
    assert.equal(invalidMonotonic.active(wallStart, invalid), false)
    assert.equal(invalidMonotonic.active(wallStart, monotonicStart), false)
  })
}
