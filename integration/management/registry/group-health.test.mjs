import assert from 'node:assert/strict'
import test from 'node:test'
import { readGroupHealth } from './group-health.mjs'

test('group health reads each feature once for scoped IDs and fails on a missing binding', () => {
  const scope = { admin: true, allowed: new Set(['a', 'b']), revision: 'revision' }
  const group = 'a'.repeat(64)
  const row = (id, site, groupId) => ({
    id, site: { id: site }, group: { id: groupId }, reportState: 'never-reported', lastReportAt: null,
  })
  const rows = () => [
    row('selected', 'a', group),
    row('other-group', 'a', 'b'.repeat(64)),
    row('other-site', 'b', group),
  ]
  const params = new URLSearchParams({ site: 'a', group })
  const outages = new Map()
  const calls = []
  const health = readGroupHealth(scope, params, rows, outages, (ids, feature) => {
    calls.push([ids, feature])
    return new Map([['selected', null]])
  })
  assert.equal(health.total, 1)
  assert.deepEqual(calls.sort((a, b) => a[1].localeCompare(b[1])), [
    [['selected'], 'clipboard.text-image'], [['selected'], 'core.host'], [['selected'], 'terminal'],
  ])
  assert.throws(() => readGroupHealth(scope, params, rows, outages, () => new Map()),
    { status: 503, code: 'unavailable' })
})
