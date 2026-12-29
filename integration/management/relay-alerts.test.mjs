import assert from 'node:assert/strict'
import test from 'node:test'
import { actorHash } from './registry/receipts.mjs'
import { admin, device, fixture, iso, item, observation, start, viewer } from './tests/relay-alerts-fixture.mjs'
import './tests/relay-alerts-integrity.mjs'

const accepted = { accepted: true }
const invalidReport = { status: 400, code: 'invalid-report' }
const forbidden = { status: 403 }

test('relay alerts aggregate 20 simultaneous failures once per device and sort pools numerically', t => {
  const fleet = Array.from({ length: 20 }, (_, index) => device(index + 1))
  const other = device(21, 3, 'b')
  const f = fixture(t, [...fleet, other])
  assert.equal(typeof f.registry.relayAlerts, 'function')
  for (const target of fleet) assert.deepEqual(f.submit(target, 1, observation()), accepted)
  assert.deepEqual(f.submit(other, 1, observation(3)), accepted)
  f.expect([item(3, 1), item(20, 20)])

  const latest = start + 17
  t.mock.timers.setTime(latest)
  assert.deepEqual(f.submit(fleet[0], 2, observation()), accepted)
  assert.throws(() => f.submit(fleet[0], 2, observation(20, 'ok')), { status: 409, code: 'invalid-sequence' })
  f.expect([item(3, 1), item(20, 20, latest)])
  const samples = f.samples()
  assert.equal(samples.length, 21)
  assert.deepEqual(samples.filter(row => row.binding === f.binding(fleet[0])), [{
    binding: f.binding(fleet[0]), sequence: 2, received_at: iso(latest), pool: 20, status: 'failed',
  }])
  assert.deepEqual(f.audits(), [start, latest].map(recordedAt => ({
    actor_hash: actorHash(admin), organization_id: 'org', recorded_at: iso(recordedAt), returned_count: 2,
  })))
})

test('latest normal and omitted reports clear failures and suspension excludes a failing device', t => {
  const [normal, omitted, suspended] = [device(1), device(2), device(3)]
  const f = fixture(t, [normal, omitted, suspended])
  for (const target of [normal, omitted, suspended]) f.submit(target, 1, observation())
  f.expect([item(20, 3)])
  f.submit(normal, 2, observation(20, 'ok'))
  f.expect([item(20, 2)])
  assert.deepEqual(f.submit(omitted, 2), accepted)
  f.expect([item(20, 1)])
  assert.equal(f.samples().some(row => row.binding === f.binding(omitted)), false)
  assert.equal(f.control(suspended, 'suspend').suspended, true)
  assert.throws(() => f.submit(suspended, 2, observation()), forbidden)
  f.expect([])
  f.restart()
  f.expect([])
})

test('relay window includes asOf and excludes future and exactly five-minute-old reports', t => {
  const [boundary, inside, future] = [device(1), device(2), device(3)]
  const f = fixture(t, [boundary, inside, future])
  f.submit(boundary, 1, observation())
  t.mock.timers.setTime(start + 1)
  f.submit(inside, 1, observation())
  t.mock.timers.setTime(start + 300_001)
  f.submit(future, 1, observation())
  t.mock.timers.setTime(start + 300_000)
  f.expect([item(20, 1, start + 1)])
  t.mock.timers.setTime(start + 300_001)
  f.expect([item(20, 1, start + 300_001)])
})

test('relay restart preserves current binding and prunes retired, moved, replaced and reassigned samples', t => {
  const [keep, retire, move, replace, change, release] = Array.from({ length: 6 }, (_, index) => device(index + 1))
  const f = fixture(t, [keep, retire, move, replace, change, release])
  for (const target of [keep, retire, move, replace, change, release]) f.submit(target, 1, observation())
  f.expect([item(20, 6)])
  const keptBinding = f.binding(keep)
  const moved = { ...move, site: 'b' }
  const replacement = { ...replace, generation: 2, fingerprint: device(30).fingerprint }
  const changed = { ...change, relayPool: 7 }
  const { relayPool: _, ...released } = release
  f.restart([keep, moved, replacement, changed, released])
  f.expect([item(20, 1)])
  assert.deepEqual(f.samples().map(row => row.binding), [keptBinding])
  assert.throws(() => f.submit(replace, 2, observation()), forbidden)
  assert.throws(() => f.submit(replacement, 1, observation(), replace.fingerprint), forbidden)
  assert.throws(() => f.submit(changed, 2, observation()), invalidReport)
  assert.throws(() => f.submit(released, 2, observation()), invalidReport)
  assert.deepEqual(f.submit(released, 2), accepted)
  assert.deepEqual(f.submit(moved, 2, observation()), accepted)
  assert.deepEqual(f.submit(replacement, 1, observation()), accepted)
  assert.deepEqual(f.submit(changed, 2, observation(7)), accepted)
  f.expect([item(7, 1), item(20, 3)])
})

test('relay observation rejects malformed and unassigned input without spending the sequence', t => {
  const assigned = device(1)
  const { relayPool: _, ...unassigned } = device(2)
  const low = device(3, 1)
  const high = device(4, 65_535)
  const f = fixture(t, [assigned, unassigned, low, high])
  f.submit(assigned, 1, observation())
  const before = [f.reports(), f.samples()]
  for (const relayObservation of [
    null, [], 'failed', {}, { pool: 20 }, { status: 'failed' },
    { pool: 20, status: 'FAILED' }, { pool: 20, status: 1 },
    { pool: 20, status: 'failed', address: 'relay.example' },
    ...[0, -1, 65_536, 20.5, '20', null, 7].map(pool => ({ pool, status: 'failed' })),
  ]) {
    assert.throws(() => f.submit(assigned, 2, { relayObservation }), invalidReport)
  }
  assert.throws(() => f.submit(unassigned, 1, observation()), invalidReport)
  assert.deepEqual([f.reports(), f.samples()], before)
  assert.deepEqual(f.submit(assigned, 2, observation()), accepted)
  assert.deepEqual(f.submit(unassigned, 1), accepted)
  assert.deepEqual(f.submit(low, 1, observation(1)), accepted)
  assert.deepEqual(f.submit(high, 1, observation(65_535)), accepted)
  f.expect([item(1, 1), item(20, 1), item(65_535, 1)])
})

test('relay reads require configured admin and empty query and audit empty results', t => {
  const f = fixture(t)
  assert.throws(() => f.read(null), { status: 401 })
  assert.throws(() => f.read(viewer), forbidden)
  assert.throws(() => f.read({ ...viewer, role: 'admin' }), forbidden)
  assert.throws(() => f.read({ ...admin, subject: 'other' }), forbidden)
  assert.throws(() => f.read(admin, 'siteId=a'), { status: 400, code: 'invalid-query' })
  assert.deepEqual(f.audits(), [])
  f.expect([])
  assert.deepEqual(f.audits(), [{
    actor_hash: actorHash(admin), organization_id: 'org', recorded_at: iso(start), returned_count: 0,
  }])
})
