import assert from 'node:assert/strict'
import test from 'node:test'
import { summarizeUpdate, syntheticUpdateRoster, updateTarget } from './registry/update-preview.mjs'

test('120 synthetic devices retain eight exclusions and 112 original stage assignments', () => {
  const roster = syntheticUpdateRoster()
  assert.equal(roster.length, 120)
  assert.equal(new Set(roster.map(row => row.id)).size, 120)
  assert.deepEqual([1, 2, 3, 4, null].map(stage => roster.filter(row => row.stage === stage).length),
    [5, 20, 40, 47, 8])
  assert.ok(roster.every(row => row.generation === 1))
  roster[0].generation++
  assert.equal(syntheticUpdateRoster()[0].generation, 1)
})

test('fleet outcome accounting preserves the full denominator with an absent report', () => {
  const devices = syntheticUpdateRoster().filter(row => row.stage !== null)
  const statuses = ['success', 'failure', 'unknown', 'held', 'canceled']
  const sizes = [85, 12, 9, 4, 2]
  const distribution = sizes.flatMap((size, index) => Array(size).fill(statuses[index]))
  const reports = devices.flatMap((device, index) => index === 97 ? [] : [{
    id: device.id, binding: updateTarget(device), status: distribution[index],
    startedAt: 10, observedAt: 20,
  }])
  const summary = summarizeUpdate(devices, reports, { from: 10, cutoffAt: 20 })
  assert.equal(summary.evidenceValid, true)
  assert.deepEqual(Object.values(summary.counts), sizes)
  assert.equal(summary.outcomes.length, 112)
})

test('duplicate, excluded, stale and mismatched reports cannot supply success', () => {
  const roster = syntheticUpdateRoster()
  const devices = roster.slice(0, 1)
  const report = { id: devices[0].id, binding: updateTarget(devices[0]), status: 'success',
    startedAt: 10, observedAt: 20, attemptId: 'stage-1' }
  const window = { from: 10, cutoffAt: 20, attemptId: 'stage-1' }
  for (const reports of [[report, report], [{ ...report, id: roster.at(-1).id }],
    [{ ...report, observedAt: 21 }], [{ ...report, status: 'other' }],
    [{ ...report, binding: { ...report.binding, generation: 2 } }],
    [{ ...report, attemptId: 'another-attempt' }]]) {
    const summary = summarizeUpdate(devices, reports, window)
    assert.equal(summary.evidenceValid, false)
    assert.equal(summary.counts.unknown, 1)
  }
})
