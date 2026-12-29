import assert from 'node:assert/strict'
import test from 'node:test'
import {
  admin, device, fixture, forbidden, invalidQuery, iso, observation, page, pc, read, report,
  rollout, row, time, unavailable, viewer,
} from './tests/trust-rollout-fixture.mjs'

test('trust rollout filters projected statuses across the full roster before paging', t => {
  const previous = Array.from({ length: 21 }, (_, index) => device(
    `pc-${String(index).padStart(2, '0')}-b`, 2 * index + 1,
  ))
  const others = Array.from({ length: 21 }, (_, index) => device(
    `pc-${String(index).padStart(2, '0')}-a`, 2 * index + 2, index === 5 ? 's2' : 's1',
  ))
  const [target, unexpected, aging, suspended, missing, outage, ...unreported] = others
  const f = fixture(t, [...previous, ...others].reverse())
  const registry = f.open({ collectionOutages: [{ site: outage.site, lastConfirmedAt: null }] })
  report(registry, aging, 1, observation(rollout.previousKeyId))
  f.clock(time + 1)
  for (const installed of previous) report(registry, installed, 1, observation(rollout.previousKeyId))
  report(registry, target, 1, observation())
  report(registry, unexpected, 1, observation('c'.repeat(32)))
  report(registry, suspended, 1, observation(rollout.previousKeyId))
  registry.controlReport(admin, suspended.id, {
    action: 'suspend', revision: registry.detail(admin, suspended.id).device.reportControl.revision,
  })
  report(registry, outage, 1, observation(rollout.previousKeyId))
  f.clock(time + 180_000)
  assert.equal(read(registry, 'status=stale').matched, 0)
  assert.equal(read(registry, 'status=previous').matched, 22)
  f.clock(time + 180_001)

  const receivedAt = iso(time + 1)
  const byStatus = {
    target: [row(target, 'target', receivedAt)],
    previous: previous.map(installed => row(installed, 'previous', receivedAt)),
    unexpected: [row(unexpected, 'unexpected', receivedAt)],
    unreported: [missing, ...unreported].map(installed => row(installed, 'unreported')),
    stale: [row(aging, 'stale', iso())],
    suspended: [row(suspended, 'suspended')],
    outage: [row(outage, 'outage')],
  }
  const counts = Object.fromEntries(Object.entries(byStatus).map(([status, items]) => [status, items.length]))
  const fields = {
    scopeRevision: registry.me(admin).scopeRevision,
    asOf: iso(time + 180_001), revision: rollout.revision, counts, total: 42,
  }
  const all = Object.values(byStatus).flat().sort((left, right) => left.id < right.id ? -1 : 1)
  for (const offset of [0, 20, 40]) page(registry, all, { offset, asOf: fields.asOf })
  for (const [status, items] of Object.entries(byStatus)) {
    assert.deepEqual(read(registry, `status=${status}`), {
      ...fields, status, matched: items.length, offset: 0, items: items.slice(0, 20),
    })
  }
  const second = {
    ...fields, status: 'previous', matched: 21, offset: 20, items: byStatus.previous.slice(20),
  }
  assert.deepEqual(read(registry, 'offset=20&status=previous'), second)
  assert.deepEqual(read(registry, 'status=previous&offset=20'), second)
  assert.deepEqual(f.rows('trust_rollout_read_audit').slice(-2).map(audit =>
    [audit.offset, audit.returned_count]), [[20, 1], [20, 1]])
  for (const query of ['status=previous&offset=40', 'status=outage&offset=20', 'status=stale&offset=20']) {
    assert.throws(() => read(registry, query), invalidQuery, query)
  }
})

test('trust rollout rejects invalid filter parameters without auditing a successful read', t => {
  const f = fixture(t)
  const registry = f.open()
  assert.deepEqual(read(registry, 'status=target'), {
    ...read(registry), status: 'target', matched: 0, items: [],
  })
  const audits = () => f.rows('trust_rollout_read_audit')
  const saved = audits()
  for (const query of [
    'status=', 'status', 'status=Previous', 'status=%20previous', 'status=previous%20',
    'status=unknown', 'status=target,previous', 'status=target&status=target',
    'status=target&status=previous', 'status=previous&offset=0&offset=20',
    'status=previous&offset=020', 'status=previous&offset=1', 'status=previous&site=s1',
  ]) assert.throws(() => read(registry, query), invalidQuery, query)
  assert.throws(() => read(registry, 'status=previous', { ...viewer, role: 'admin' }), forbidden)
  assert.throws(() => read(registry, 'status=target&offset=20'), invalidQuery)
  assert.deepEqual(audits(), saved)
})

test('unconfigured trust rollout returns an audited empty filtered page', t => {
  const f = fixture(t)
  const registry = f.open({ trustRollout: undefined })
  const legacy = read(registry)
  assert.equal(legacy.revision, null)
  assert.equal(legacy.total, 0)
  assert.deepEqual(read(registry, 'status=unreported&offset=0'), {
    ...legacy, status: 'unreported', matched: 0, items: [],
  })
  assert.throws(() => read(registry, 'status=unreported&offset=20'), invalidQuery)
  assert.deepEqual(f.rows('trust_rollout_read_audit').map(audit =>
    [audit.revision, audit.offset, audit.returned_count]), [[null, 0, 0], [null, 0, 0]])
})

test('filtered trust rollout reads require the current registry scope', t => {
  const remote = device('remote', 2, 's2')
  const f = fixture(t, [pc, remote])
  const original = f.open()
  for (const installed of [pc, remote]) report(original, installed, 1, observation(rollout.previousKeyId))
  const before = read(original, 'status=previous')
  assert.deepEqual(before.items, [row(pc, 'previous', iso()), row(remote, 'previous', iso())])

  const current = f.open({ devices: [pc], sites: [{ id: 's1', label: 's1' }] })
  const audits = () => f.rows('trust_rollout_read_audit')
  const saved = audits()
  assert.throws(() => read(original, 'status=previous'), unavailable)
  assert.deepEqual(audits(), saved)
  const after = read(current, 'status=previous')
  assert.deepEqual(after, {
    ...before, scopeRevision: current.me(admin).scopeRevision,
    counts: { ...before.counts, previous: 1 }, total: 1, matched: 1, items: [row(pc, 'previous', iso())],
  })
  assert.notEqual(after.scopeRevision, before.scopeRevision)
})

test('filtered trust rollout refuses to return data if its audit insert fails', t => {
  const f = fixture(t)
  const registry = f.open()
  report(registry, pc, 1, observation(rollout.previousKeyId))
  const query = 'status=previous'
  const before = read(registry, query)
  const audits = () => f.rows('trust_rollout_read_audit')
  const saved = audits()
  assert.deepEqual(saved.map(audit => [audit.offset, audit.returned_count]), [[0, 1]])
  for (const action of ["RAISE(ABORT, 'fixture audit failure')", 'RAISE(IGNORE)']) {
    f.db.exec(`CREATE TRIGGER fail_audit BEFORE INSERT ON trust_rollout_read_audit BEGIN SELECT ${action}; END`)
    assert.throws(() => read(registry, query), unavailable)
    assert.deepEqual(audits(), saved)
    f.db.exec('DROP TRIGGER fail_audit')
  }
  assert.deepEqual(read(registry, query), before)
  assert.equal(audits().length, 2)
})
