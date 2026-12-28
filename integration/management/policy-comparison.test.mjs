import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { createRegistry } from './registry.mjs'
import { validClientQuery } from './server/http.mjs'

const now = Date.parse('2026-01-01T00:20:00Z')
const admin = { id: 'admin', issuer: 'issuer', subject: 'admin', role: 'admin', label: 'Admin', sites: [] }
const viewer = { ...admin, id: 'viewer', subject: 'viewer', role: 'viewer', sites: ['north'] }
const same = { version: 1, local: 'deny', effective: 'deny' }
const different = { version: 2, local: 'allow', effective: 'deny' }
const both = { terminal: same, 'clipboard.text-image': different }
const reversed = { terminal: different, 'clipboard.text-image': same }
const modules = [['terminal', 'terminal'], ['clipboard.text-image', 'clipboard']]
const states = ['same', 'different', 'unverified']
const expired = { status: 400, code: 'cursor-expired' }
const forbidden = { status: 403, code: 'forbidden' }
const unavailable = { status: 503, code: 'unavailable' }
const ids = page => page.items.map(({ id }) => id)

function fixture(t, inventory) {
  t.mock.timers.enable({ apis: ['Date'], now })
  const directory = mkdtempSync(join(tmpdir(), 'rete-policy-comparison-'))
  const db = join(directory, 'fleet.sqlite')
  const devices = inventory.map(([id, site = 'north'], index) => ({
    id, site, name: id, generation: 1, fingerprint: (index + 1).toString(16).padStart(64, '0'),
  }))
  const registry = createRegistry({
    db, devices, members: [admin, viewer], organization: { id: 'org', label: 'Organization' },
    sites: ['north', 'south', 'outage'].map(id => ({ id, label: id })),
    plannedAssets: [{ id: 'planned', name: 'Planned', site: 'north' }],
    collectionOutages: [{ site: 'outage', lastConfirmedAt: null }],
  })
  const sql = new DatabaseSync(db)
  t.after(() => {
    sql.close()
    registry.close()
    rmSync(directory, { recursive: true, force: true })
  })
  const detail = id => registry.detail(admin, id).device
  return {
    sql,
    binding: id => sql.prepare('SELECT binding FROM assignment WHERE id = ?').get(id).binding,
    list: (query = {}, member = admin) => registry.list(member, new URLSearchParams(query)),
    health: query => registry.groupHealth(admin, new URLSearchParams({ policy: '1', ...query })),
    report(id, observation = null, sequence = 1, receivedAt = Date.now()) {
      const { fingerprint, generation } = devices.find(device => device.id === id)
      const previous = Date.now()
      t.mock.timers.setTime(receivedAt)
      try {
        assert.deepEqual(registry.report(fingerprint, {
          id, generation, sequence, os: 'linux', version: '1.0.0',
          ...(observation !== null && { policyObservation: observation }),
        }), { accepted: true })
      } finally {
        t.mock.timers.setTime(previous)
      }
    },
    assign(id, group) {
      registry.assign(admin, { targets: [{ id, editVersion: detail(id).editVersion }], changes: { group } })
      return detail(id).group.id
    },
    suspend(id) {
      registry.controlReport(admin, id, { action: 'suspend', revision: detail(id).reportControl.revision })
    },
  }
}

test('six SQLite filters match scoped group health counts and return only list evidence', t => {
  const nonNormal = ['never', 'suspended', 'future', 'delayed', 'stale']
  const unobserved = ['omitted', 'legacy', ...nonNormal]
  const inventory = ['alpha', 'beta', 'partial', ...unobserved]
  const f = fixture(t, [...inventory.map(id => [id]), ['remote', 'south'], ['interrupted', 'outage']])
  const group = f.assign('alpha', 'Alpha')
  f.assign('omitted', 'Alpha')
  f.report('alpha', both)
  f.report('beta', reversed)
  f.report('partial', { terminal: same })
  for (const id of ['omitted', 'legacy', 'remote', 'interrupted', 'suspended']) f.report(id, both)
  f.report('omitted', null, 2)
  f.report('future', both, 1, now + 1)
  f.report('delayed', both, 1, now - 180_001)
  f.report('stale', both, 1, now - 900_001)
  f.suspend('suspended')
  f.sql.prepare('UPDATE report_history SET policy_observation = NULL WHERE binding = ?').run(f.binding('legacy'))

  const expected = {
    terminal: [['alpha', 'partial'], ['beta'], unobserved],
    clipboard: [['beta'], ['alpha'], [...unobserved, 'partial']],
  }
  const scoped = { site: 'north' }
  const health = f.health({ ...scoped, breakdown: '1' })
  assert.deepEqual(health.reports, {
    suspended: 1, outage: 0, pending: 1, never: 1, delayed: 1, longUnreported: 1, normal: 5,
  })
  const grouped = health.breakdown.find(row => row.groupId === group)
  const unassigned = health.breakdown.find(row => row.groupId === null)
  const baseline = f.list(scoped)
  assert.equal(baseline.planned, 1)

  for (const [module, key] of modules) {
    for (const [index, state] of states.entries()) {
      const policyReport = `${module}:${state}`
      const aggregateKey = state === 'unverified' ? 'unknown' : state
      const query = { ...scoped, policyReport }
      assert.equal(validClientQuery(new URLSearchParams(query)), true)
      for (const [scope, aggregate, eligible] of [
        [{}, health, inventory],
        [{ group }, grouped, ['alpha', 'omitted']],
        [{ assignmentGap: 'group' }, unassigned, inventory.filter(id => !['alpha', 'omitted'].includes(id))],
      ]) {
        const page = f.list({ ...query, ...scope })
        const matches = expected[key][index].filter(id => eligible.includes(id)).sort()
        assert.deepEqual(ids(page).sort(), matches, policyReport)
        assert.equal(page.total, aggregate.policyCounts[key][aggregateKey])
        assert.equal(page.total, matches.length)
        assert.equal(page.planned, 0)
        assert.equal(page.policyReport, policyReport)
        assert.equal(page.assignmentGap, scope.assignmentGap)
        assert.ok(page.selectionCursor)
        for (const row of page.items) {
          assert.deepEqual(row, {
            ...baseline.items.find(item => item.id === row.id),
            policyReport,
          })
        }
      }
      assert.throws(() => f.list(query, viewer), forbidden)
    }
  }

  assert.deepEqual(ids(f.list({ ...scoped, group, assignmentGap: 'group', policyReport: 'terminal:same' })), [])
  assert.deepEqual(ids(f.list({ ...scoped, q: ' PART ', os: 'linux', policyReport: 'terminal:same' })), ['partial'])
  assert.equal(f.health({ site: 'outage' }).reports.outage, 1)
  assert.deepEqual(ids(f.list({ site: 'outage', policyReport: 'terminal:unverified' })), ['interrupted'])
  assert.deepEqual(ids(f.list({ policyReport: 'terminal:same' })).sort(), ['alpha', 'partial', 'remote'])
  for (const state of ['allow', 'approval_required', 'deny', 'unknown', 'lower', 'changed', 'incomparable']) {
    assert.equal(Object.hasOwn(f.list({ ...scoped, policyReport: `terminal:${state}` }), 'selectionCursor'), false)
  }
  const legacy = f.list({ ...scoped, policyReport: 'terminal:unknown' })
  assert.equal(ids(legacy).includes('legacy'), false)
  assert.equal(ids(legacy).includes('omitted'), true)
})

test('comparison validates in-scope latest normal evidence and fails closed on corruption', t => {
  const f = fixture(t, [['selected'], ['other'], ['suspended'], ['remote', 'south']])
  const group = f.assign('selected', 'Selected')
  for (const id of ['selected', 'other', 'suspended', 'remote']) f.report(id, both)
  f.report('selected', both, 2)
  f.suspend('suspended')

  const history = f.sql.prepare('UPDATE report_history SET policy_observation = ? WHERE binding = ? AND sequence = ?')
  for (const id of ['selected', 'other', 'suspended', 'remote']) history.run('{broken', f.binding(id), 1)
  const query = { site: 'north', policyReport: 'terminal:same' }
  assert.deepEqual(ids(f.list({ ...query, group })), ['selected'])
  assert.throws(() => f.list(query), unavailable)
  assert.throws(() => f.list({ ...query, site: 'south' }), unavailable)
  history.run(JSON.stringify(both), f.binding('other'), 1)
  assert.deepEqual(ids(f.list({ ...query, policyReport: 'terminal:unverified' })), ['suspended'])

  const binding = f.binding('selected')
  history.run(JSON.stringify(reversed), binding, 2)
  assert.throws(() => f.list({ ...query, group }), unavailable)
  history.run(null, binding, 2)
  assert.deepEqual(ids(f.list({ ...query, group, policyReport: 'terminal:unverified' })), ['selected'])
  f.sql.prepare('UPDATE report_policy_observation SET sequence = 1 WHERE binding = ?').run(binding)
  assert.throws(() => f.list({ ...query, group, policyReport: 'terminal:unverified' }), unavailable)
  f.sql.prepare('UPDATE report_policy_observation SET sequence = 2 WHERE binding = ?').run(binding)
  f.sql.prepare('DELETE FROM report_history WHERE binding = ? AND sequence = 2').run(binding)
  assert.throws(() => f.list({ ...query, group }), unavailable)
})

function assertExpired(f, query, page) {
  assert.ok(page.nextCursor)
  assert.ok(page.selectionCursor)
  assert.throws(() => f.list({ ...query, cursor: page.nextCursor }), expired)
  assert.throws(() => f.list({ ...query, limit: '100', cursor: page.selectionCursor }), expired)
}

test('both cursors recheck freshness and expire after the three-minute boundary', t => {
  const f = fixture(t, [['first'], ['second']])
  f.report('first', both)
  t.mock.timers.tick(60_000)
  f.report('second', both)
  const query = { policyReport: 'terminal:same', limit: '1' }
  const initial = f.list(query)
  assert.deepEqual(ids(initial), ['first'])
  assert.ok(initial.nextCursor)
  assert.ok(initial.selectionCursor)
  t.mock.timers.tick(120_000)
  assert.deepEqual(ids(f.list({ ...query, cursor: initial.nextCursor })), ['second'])
  assert.deepEqual(ids(f.list({ ...query, limit: '100', cursor: initial.selectionCursor })), ['first', 'second'])
  t.mock.timers.tick(1)
  assertExpired(f, query, initial)
  assert.deepEqual(ids(f.list(query)), ['second'])
  assert.deepEqual(ids(f.list({ policyReport: 'terminal:unverified' })), ['first'])
})

test('same-millisecond re-report and group move invalidate display and selection cursors', t => {
  const f = fixture(t, [['first'], ['second']])
  const group = f.assign('first', 'Alpha')
  f.assign('second', 'Alpha')
  for (const id of ['first', 'second']) f.report(id, both)
  const query = { site: 'north', group, policyReport: 'clipboard.text-image:different', limit: '1' }
  const initial = f.list(query)
  const collect = { ...query, limit: '100', cursor: initial.selectionCursor }
  assert.ok(initial.selectionCursor)
  const originalSelection = f.list(collect)
  assert.deepEqual(ids(originalSelection), ['first', 'second'])
  f.report('second', both, 2)
  const repeated = f.list(query)
  assert.equal(repeated.asOf, initial.asOf)
  assert.deepEqual(repeated.items, initial.items)
  assert.equal(repeated.total, initial.total)
  assertExpired(f, query, initial)

  const destination = f.assign('second', 'Beta')
  assertExpired(f, query, repeated)
  assert.deepEqual(ids(f.list(query)), ['first'])
  assert.deepEqual(ids(f.list({ ...query, group: destination })), ['second'])
  assert.equal(f.health({ site: 'north', group }).policyCounts.clipboard.different, 1)
  assert.equal(f.health({ site: 'north', group: destination }).policyCounts.clipboard.different, 1)
})

test('first-page selection cursor yields the same filtered ordering across the 100-row boundary', t => {
  const selected = Array.from({ length: 102 }, (_, index) => `desk-${String(index).padStart(3, '0')}`)
  const f = fixture(t, [...selected.map(id => [id]), ['assigned'], ['other'], ['remote', 'south']])
  for (const id of [...selected, 'assigned', 'remote']) f.report(id, both)
  f.report('other', reversed)
  const group = f.assign('assigned', 'Alpha')
  const query = {
    site: 'north', assignmentGap: 'group', policyReport: 'clipboard.text-image:different',
    sort: 'name', direction: 'desc', limit: '50',
  }
  const first = f.list(query)
  assert.ok(first.nextCursor)
  assert.ok(first.selectionCursor)
  const second = f.list({ ...query, cursor: first.nextCursor })
  assert.ok(second.nextCursor)
  const third = f.list({ ...query, cursor: second.nextCursor })
  const collect = { ...query, limit: '100', cursor: first.selectionCursor }
  const selection = f.list(collect)
  assert.ok(selection.nextCursor)
  const remainder = f.list({ ...collect, cursor: selection.nextCursor })
  assert.equal(remainder.nextCursor, null)
  assert.equal(third.nextCursor, null)
  assert.equal(selection.items.length, 100)
  assert.equal(remainder.items.length, 2)
  assert.deepEqual([...ids(selection), ...ids(remainder)], selected.toReversed())
  assert.deepEqual([...selection.items, ...remainder.items], [...first.items, ...second.items, ...third.items])
  for (const page of [first, second, third, selection, remainder]) {
    assert.equal(page.total, selected.length)
    assert.equal(page.asOf, first.asOf)
    assert.equal(page.selectionCursor, first.selectionCursor)
  }
  assert.throws(() => f.list({ ...collect, group }), expired)
  assert.throws(() => f.list({ ...collect, assignmentGap: 'owner' }), expired)
  assert.throws(() => f.list({ ...collect, policyReport: 'terminal:same' }), expired)
  assert.throws(() => f.list({ ...query, cursor: first.selectionCursor }), expired)
  assert.throws(() => f.list(collect, viewer), forbidden)
})
