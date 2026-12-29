import assert from 'node:assert/strict'
import test from 'node:test'
import {
  admin, device, fixture, forbidden, invalidQuery, iso, observation, page, pc, read, report,
  rollout, row, time, unavailable, viewer,
} from './tests/trust-rollout-fixture.mjs'

test('trust rollout projects all seven states, with suspension, outage and freshness precedence', t => {
  const devices = Array.from({ length: 7 }, (_, i) => device(`pc${i}`, i + 1, i >= 5 ? 's2' : 's1'))
  const [target, previous, unexpected, missing, stale, suspended, outage] = devices
  const f = fixture(t, devices)
  const registry = f.open({ collectionOutages: [{ site: 's2', lastConfirmedAt: null }] })
  assert.deepEqual(report(registry, stale, 1, observation()), { accepted: true })
  f.clock(time + 1)
  report(registry, target, 1, observation(), {
    policyObservation: { terminal: { version: 1, local: 'deny', effective: 'deny' } },
  })
  report(registry, previous, 1, observation(rollout.previousKeyId))
  report(registry, unexpected, 1, observation('c'.repeat(32)))
  report(registry, suspended, 1, observation())
  registry.controlReport(admin, suspended.id, {
    action: 'suspend', revision: registry.detail(admin, suspended.id).device.reportControl.revision,
  })
  f.clock(time + 180_000)
  assert.equal(read(registry).items[4].status, 'target')
  f.clock(time + 180_001)
  page(registry, [
    row(target, 'target', iso(time + 1)), row(previous, 'previous', iso(time + 1)),
    row(unexpected, 'unexpected', iso(time + 1)), row(missing, 'unreported'),
    row(stale, 'stale', iso()), row(suspended, 'suspended'), row(outage, 'outage'),
  ], { asOf: iso(time + 180_001) })
})

test('trust rollout pages ASCII IDs and counts only active registrations', t => {
  const ids = ['Z', ...Array.from({ length: 20 }, (_, i) => `a${String(i).padStart(2, '0')}`)]
  const devices = ids.map((id, i) => device(id, i + 1))
  const retired = device('Retired', 80)
  const f = fixture(t, devices)
  f.open({ devices: [...devices, retired] })
  const registry = f.open({
    devices: [...devices].reverse(), plannedAssets: [{ id: 'Planned', name: 'Planned', site: 's1' }],
  })
  const items = devices.map(installed => row(installed, 'unreported'))
  page(registry, items)
  assert.deepEqual(read(registry, 'offset=0'), read(registry))
  page(registry, items, { offset: 20 })
  for (const query of [
    'offset=40', 'offset=1', 'offset=020', 'offset=%2B20', 'offset=-20', 'offset=',
    'offset=20.0', 'offset=2e1', 'offset=9007199254741000', 'offset=0&offset=20', 'site=s1',
  ]) assert.throws(() => read(registry, query), invalidQuery, query)
  assert.throws(() => read(registry, '', viewer), { status: 403 })
})

test('trust rollout requires current binding, organization, revision and increasing sequence', t => {
  const registry = fixture(t).open()
  assert.throws(() => report(registry, pc, 1, observation(undefined, { organizationId: 'other' })), forbidden)
  assert.throws(() => report(registry, pc, 1, observation(undefined, { revision: 1 })),
    { status: 409, code: 'invalid-trust-revision' })
  for (const invalid of [
    null, [], { ...observation(), extra: true }, { revision: 2, keyId: rollout.targetKeyId },
    observation('B'.repeat(32)), observation(undefined, { revision: 0 }),
    observation(undefined, { revision: Number.MAX_SAFE_INTEGER + 1 }),
    observation(undefined, { organizationId: 'invalid org' }),
  ]) assert.throws(() => report(registry, pc, 1, invalid), { status: 400, code: 'invalid-report' })
  assert.throws(() => report(registry, pc, 1, observation(), { generation: 2 }), forbidden)
  assert.throws(() => report(registry, device('missing', 2), 1, observation()), forbidden)
  report(registry, pc, 2, observation())
  assert.throws(() => report(registry, pc, 1, observation(rollout.previousKeyId)),
    { status: 409, code: 'invalid-sequence' })
  assert.throws(() => report(registry, pc, 2), { status: 409, code: 'invalid-sequence' })
  page(registry, [row(pc, 'target', iso())])
  report(registry, pc, 3)
  page(registry, [row(pc, 'unreported')])
})

test('trust rollout restarts preserve evidence, reject conflicting startup atomically, and reset on revision or replacement', t => {
  const f = fixture(t)
  const first = f.open()
  report(first, pc, 1, observation())
  const snapshot = () => ['installation', 'assignment', 'enrollment_event', 'used_certificate'].map(f.rows)
  const before = snapshot()
  const replacement = device(pc.id, 2, 's2', 2)
  for (const conflict of [
    { ...rollout, revision: 1 },
    { ...rollout, revision: 1, targetKeyId: 'c'.repeat(32) },
    { ...rollout, targetKeyId: 'c'.repeat(32) },
  ]) {
    assert.throws(() => f.open({ devices: [replacement], trustRollout: conflict }))
    assert.deepEqual(snapshot(), before)
    page(first, [row(pc, 'target', iso())])
  }

  const restarted = f.open()
  page(restarted, [row(pc, 'target', iso())])
  assert.throws(() => read(first), unavailable)
  assert.throws(() => report(first, pc, 2, observation()), unavailable)
  const advanced = { ...rollout, revision: 3 }
  const current = f.open({ trustRollout: advanced })
  page(current, [row(pc, 'unreported')], { revision: 3 })
  report(current, pc, 2, observation(undefined, { revision: 3 }))
  assert.throws(() => read(restarted), unavailable)
  assert.throws(() => report(restarted, pc, 3), unavailable)
  page(current, [row(pc, 'target', iso())], { revision: 3 })

  const replaced = f.open({ devices: [replacement], trustRollout: advanced })
  assert.throws(() => report(replaced, pc, 3), forbidden)
  assert.throws(() => report(current, pc, 3), forbidden)
  page(replaced, [row(replacement, 'unreported')], { revision: 3 })
  report(replaced, replacement, 1, observation(undefined, { revision: 3 }))
  page(replaced, [row(replacement, 'target', iso())], { revision: 3 })
})

test('activation fences previously disabled handles and reactivation discards old evidence', t => {
  const f = fixture(t)
  const disabled = f.open({ trustRollout: undefined })
  const peer = f.open({ trustRollout: undefined })
  page(disabled, [], { revision: null })
  assert.throws(() => read(disabled, 'offset=20'), invalidQuery)
  assert.throws(() => report(disabled, pc, 1, observation()), forbidden)
  report(disabled, pc, 1)
  report(peer, pc, 2)
  const enabled = f.open()
  report(enabled, pc, 3, observation())
  assert.throws(() => read(disabled), unavailable)
  assert.throws(() => report(peer, pc, 4), unavailable)
  page(enabled, [row(pc, 'target', iso())])

  const turnedOff = f.open({ trustRollout: undefined })
  assert.throws(() => read(enabled), unavailable)
  assert.throws(() => report(enabled, pc, 4), unavailable)
  page(turnedOff, [], { revision: null })
  assert.throws(() => f.open({ trustRollout: { ...rollout, revision: 1 } }))
  assert.throws(() => f.open({ trustRollout: { ...rollout, targetKeyId: 'c'.repeat(32) } }))
  const reenabled = f.open()
  page(reenabled, [row(pc, 'unreported')])
  assert.throws(() => report(turnedOff, pc, 4), unavailable)
  report(reenabled, pc, 4, observation())
  page(reenabled, [row(pc, 'target', iso())])
})

test('same revision fences a handle whose configured administrator was downgraded', t => {
  const f = fixture(t)
  const old = f.open()
  report(old, pc, 1, observation())
  const downgraded = { ...admin, role: 'viewer' }
  const current = f.open({ members: [downgraded, viewer] })
  assert.throws(() => read(current), { status: 403 })
  assert.throws(() => read(old), unavailable)
  assert.throws(() => report(old, pc, 2), unavailable)
  assert.deepEqual(report(current, pc, 2), { accepted: true })
})

test('trust rollout fails closed on unavailable storage or an audit that cannot persist', t => {
  const f = fixture(t)
  const registry = f.open()
  report(registry, pc, 1, observation())
  const audits = () => f.rows('trust_rollout_read_audit')
  page(registry, [row(pc, 'target', iso())])
  const before = audits()
  assert.equal(before.length, 1)
  f.clock(time - 1)
  assert.throws(() => read(registry), unavailable)
  f.clock(time)
  f.db.prepare('UPDATE installation SET received_at = ? WHERE id = ?').run(iso(time - 1), pc.id)
  assert.throws(() => read(registry), unavailable)
  f.db.prepare('UPDATE installation SET received_at = ? WHERE id = ?').run(iso(), pc.id)
  f.db.exec('BEGIN IMMEDIATE')
  try {
    assert.throws(() => read(registry), unavailable)
    assert.throws(() => report(registry, pc, 2), unavailable)
  } finally {
    f.db.exec('ROLLBACK')
  }
  for (const action of ["RAISE(ABORT, 'fixture audit failure')", 'RAISE(IGNORE)']) {
    f.db.exec(`CREATE TRIGGER fail_audit BEFORE INSERT ON trust_rollout_read_audit BEGIN SELECT ${action}; END`)
    assert.throws(() => read(registry), unavailable)
    assert.deepEqual(audits(), before)
    f.db.exec('DROP TRIGGER fail_audit')
  }
  page(registry, [row(pc, 'target', iso())])
  assert.equal(audits().length, 2)
})

test('invalid rollout configuration leaves the registered installation intact', t => {
  const f = fixture(t)
  const registry = f.open()
  report(registry, pc, 1, observation())
  const before = f.rows('installation')
  const devices = [device(pc.id, 2, 's2', 2)]
  for (const invalid of [
    null, { ...rollout, organizationId: 'other' }, { ...rollout, revision: 0 },
    { ...rollout, targetKeyId: rollout.previousKeyId }, { ...rollout, extra: true },
  ]) assert.throws(() => f.open({ devices, trustRollout: invalid }))
  assert.deepEqual(f.rows('installation'), before)
  page(registry, [row(pc, 'target', iso())])
})
