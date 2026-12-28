import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { createRegistry } from './registry.mjs'

const admin = { id: 'admin', issuer: 'issuer', subject: 'admin', role: 'admin', label: 'Admin', sites: [] }
const now = Date.parse('2026-01-01T00:20:00.000Z')
const same = { version: 1, local: 'deny', effective: 'deny' }
const different = { version: 2, local: 'allow', effective: 'approval_required' }
const both = { terminal: same, 'clipboard.text-image': different }
const counts = (same, different, unknown) => ({ same, different, unknown })
const policy = (terminal, clipboard) => ({ terminal: counts(...terminal), clipboard: counts(...clipboard) })
const unknown = total => policy([0, 0, total], [0, 0, total])
const unavailable = { status: 503, code: 'unavailable' }

function fixture(t, inventory) {
  t.mock.timers.enable({ apis: ['Date'], now })
  const directory = mkdtempSync(join(tmpdir(), 'rete-group-policy-'))
  const db = join(directory, 'fleet.sqlite')
  t.after(() => rmSync(directory, { force: true, recursive: true }))
  const devices = inventory.map(([id, site], index) => ({
    id, site, name: id, generation: 1, fingerprint: (index + 1).toString(16).padStart(64, '0'),
  }))
  const registry = createRegistry({
    db, devices, members: [admin], organization: { id: 'org', label: 'Organization' },
    sites: ['a', 'b', 'outage', 'empty'].map(id => ({ id, label: id })),
    collectionOutages: [{ site: 'outage', lastConfirmedAt: null }],
  })
  const sql = new DatabaseSync(db)
  t.after(() => { sql.close(); registry.close() })
  const detail = id => registry.detail(admin, id).device
  return {
    sql,
    binding: id => sql.prepare('SELECT binding FROM assignment WHERE id = ?').get(id).binding,
    submit(id, sequence, policyObservation, time = now) {
      const { fingerprint, generation } = devices.find(device => device.id === id)
      t.mock.timers.setTime(time)
      try {
        assert.deepEqual(registry.report(fingerprint, {
          id, generation, sequence, os: 'linux', version: '1.0.0',
          ...(policyObservation !== undefined && { policyObservation }),
        }), { accepted: true })
      } finally {
        t.mock.timers.setTime(now)
      }
    },
    assign(id, group) {
      registry.assign(admin, { targets: [{ id, editVersion: detail(id).editVersion }], changes: { group } })
      return detail(id).group.id
    },
    suspend(id) {
      registry.controlReport(admin, id, { action: 'suspend', revision: detail(id).reportControl.revision })
    },
    read(params = {}, includePolicy = true) {
      const query = new URLSearchParams({ site: 'a', ...params })
      if (includePolicy) query.set('policy', '1')
      return registry.groupHealth(admin, query)
    },
  }
}

function checkBreakdown(result, expected) {
  assert.deepEqual(new Map(result.breakdown.map(row => [row.groupId, row.policyCounts])), expected)
  assert.equal(result.breakdown.length, expected.size)
  for (const module of ['terminal', 'clipboard']) {
    for (const { total, reports, policyCounts } of [result, ...result.breakdown]) {
      const { same, different, unknown } = policyCounts[module]
      for (const count of [same, different, unknown]) assert.ok(Number.isSafeInteger(count) && count >= 0)
      assert.equal(same + different + unknown, total)
      assert.ok(same + different <= reports.normal)
    }
    for (const key of ['same', 'different', 'unknown']) {
      assert.equal(result.breakdown.reduce((sum, row) => sum + row.policyCounts[module][key], 0),
        result.policyCounts[module][key])
    }
  }
}

test('group policy reconciles normal reports, missing evidence and non-normal states across current groups', t => {
  const f = fixture(t, [
    ...['both', 'partial', 'omitted', 'never', 'suspended', 'future', 'delayed', 'stale'].map(id => [id, 'a']),
    ['outside', 'b'], ['interrupted', 'outage'],
  ])
  const alpha = f.assign('both', 'Alpha')
  f.assign('future', 'Alpha')
  const beta = f.assign('partial', 'Beta')
  f.assign('omitted', 'Beta')
  const outside = f.assign('outside', 'Alpha')
  assert.notEqual(outside, alpha)

  f.submit('both', 1, both)
  f.submit('partial', 1, { terminal: different })
  f.submit('omitted', 1, both)
  f.submit('omitted', 2)
  for (const id of ['suspended', 'outside', 'interrupted']) f.submit(id, 1, both)
  f.submit('future', 1, both, now + 1)
  f.submit('delayed', 1, both, now - 180_001)
  f.submit('stale', 1, both, now - 900_001)
  f.suspend('suspended')

  const result = f.read({ breakdown: '1' })
  assert.deepEqual(result.reports, {
    suspended: 1, outage: 0, pending: 1, never: 1, delayed: 1, longUnreported: 1, normal: 3,
  })
  assert.deepEqual(result.policyCounts, policy([1, 1, 6], [0, 1, 7]))
  checkBreakdown(result, new Map([
    [alpha, policy([1, 0, 1], [0, 1, 1])],
    [beta, policy([0, 1, 1], [0, 0, 2])],
    [null, unknown(4)],
  ]))
  assert.deepEqual(f.read({ group: beta }).policyCounts, policy([0, 1, 1], [0, 0, 2]))
  assert.deepEqual(f.read({ site: 'b', group: outside }).policyCounts, policy([1, 0, 0], [0, 1, 0]))
  assert.throws(() => f.read({ site: 'b', group: alpha }), { status: 404, code: 'not-found' })
  const outage = f.read({ site: 'outage' })
  assert.equal(outage.reports.outage, 1)
  assert.deepEqual(outage.policyCounts, unknown(1))
  const empty = f.read({ site: 'empty', breakdown: '1' })
  assert.deepEqual(empty.policyCounts, unknown(0))
  checkBreakdown(empty, new Map())

  f.assign('both', 'Beta')
  const moved = f.read({ breakdown: '1' })
  assert.deepEqual(moved.policyCounts, result.policyCounts)
  checkBreakdown(moved, new Map([
    [alpha, unknown(1)],
    [beta, policy([1, 1, 1], [0, 1, 2])],
    [null, unknown(4)],
  ]))
})

test('group policy validates only the latest normal evidence inside the requested site and group', t => {
  const f = fixture(t, [['selected', 'a'], ['other', 'a'], ['suspended', 'a'], ['future', 'a'],
    ['outside', 'b'], ['interrupted', 'outage']])
  const selected = f.assign('selected', 'Selected')
  for (const id of ['selected', 'other', 'suspended', 'future', 'outside', 'interrupted']) {
    f.submit(id, 1, both, id === 'future' ? now + 1 : now)
  }
  f.submit('selected', 2, { 'clipboard.text-image': same })
  f.suspend('suspended')
  const corrupt = f.sql.prepare("UPDATE report_history SET policy_observation = '{broken' WHERE binding = ? AND sequence = 1")
  for (const id of ['selected', 'other', 'suspended', 'future', 'outside', 'interrupted']) {
    corrupt.run(f.binding(id))
  }
  const corruptCurrent = f.sql.prepare("UPDATE report_policy_observation SET observation = '{broken' WHERE binding = ?")
  for (const id of ['other', 'suspended', 'future', 'outside', 'interrupted']) {
    corruptCurrent.run(f.binding(id))
  }

  assert.deepEqual(f.read({ group: selected }).policyCounts, policy([0, 0, 1], [1, 0, 0]))
  assert.deepEqual(f.read({ site: 'outage' }).policyCounts, unknown(1))
  assert.throws(() => f.read({ breakdown: '1' }), unavailable)
  assert.throws(() => f.read({ site: 'b' }), unavailable)
  const legacy = f.read({ breakdown: '1' }, false)
  assert.equal(legacy.total, 4)
  assert.equal(Object.hasOwn(legacy, 'policyCounts'), false)
  assert.ok(legacy.breakdown.every(row => !Object.hasOwn(row, 'policyCounts')))

  const other = f.binding('other')
  f.sql.prepare('UPDATE report_history SET policy_observation = ? WHERE binding = ?').run(JSON.stringify(both), other)
  f.sql.prepare('UPDATE report_policy_observation SET observation = ? WHERE binding = ?').run(JSON.stringify(both), other)
  assert.deepEqual(f.read({ breakdown: '1' }).policyCounts, policy([1, 0, 3], [1, 1, 2]))
})

test('group policy fails closed on missing or inconsistent latest history and current observation', t => {
  const f = fixture(t, [['device', 'a']])
  f.submit('device', 1, both)
  f.submit('device', 2, both)
  const binding = f.binding('device')
  const history = f.sql.prepare('UPDATE report_history SET policy_observation = ?, received_at = ? WHERE binding = ? AND sequence = 2')
  const current = f.sql.prepare('UPDATE report_policy_observation SET observation = ?, sequence = ? WHERE binding = ?')
  const observed = JSON.stringify(both)
  const receivedAt = new Date(now).toISOString()

  for (const value of ['{broken', 'null', '{}', JSON.stringify({ terminal: same }),
    JSON.stringify({ ...both, terminal: different })]) {
    history.run(value, receivedAt, binding)
    assert.throws(() => f.read(), unavailable, value)
  }
  history.run(observed, new Date(now - 1).toISOString(), binding)
  assert.throws(() => f.read(), unavailable)
  history.run(observed, receivedAt, binding)
  current.run(observed, 1, binding)
  assert.throws(() => f.read(), unavailable)
  current.run(observed, 2, binding)
  f.sql.prepare('DELETE FROM report_policy_observation WHERE binding = ?').run(binding)
  assert.throws(() => f.read(), unavailable)
  f.sql.prepare('INSERT INTO report_policy_observation (binding, sequence, observation) VALUES (?, 2, ?)')
    .run(binding, observed)
  f.sql.prepare('DELETE FROM report_history WHERE binding = ? AND sequence = 2').run(binding)
  assert.throws(() => f.read(), unavailable)
})

test('SQL NULL latest policy history stays unknown but any current observation must still be valid', t => {
  const f = fixture(t, [['legacy', 'a']])
  f.submit('legacy', 1, both)
  const binding = f.binding('legacy')
  f.sql.prepare('UPDATE report_history SET policy_observation = NULL WHERE binding = ?').run(binding)
  assert.deepEqual(f.read().policyCounts, unknown(1))

  const current = f.sql.prepare('UPDATE report_policy_observation SET observation = ?, sequence = ? WHERE binding = ?')
  for (const [observation, sequence] of [
    [JSON.stringify(both), 2],
    ['{broken', 1],
    [JSON.stringify({ ...both, extra: same }), 1],
    [JSON.stringify({ ...both, 'clipboard.text-image': { ...different, version: 0 } }), 1],
  ]) {
    current.run(observation, sequence, binding)
    assert.throws(() => f.read(), unavailable)
  }
  f.sql.prepare('DELETE FROM report_policy_observation WHERE binding = ?').run(binding)
  assert.deepEqual(f.read().policyCounts, unknown(1))
})
