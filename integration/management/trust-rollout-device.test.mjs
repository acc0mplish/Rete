import assert from 'node:assert/strict'
import test from 'node:test'
import {
  device, fixture, forbidden, invalidQuery, iso, observation, pc, read, report, row, viewer,
} from './tests/trust-rollout-fixture.mjs'

test('trust rollout matches an exact device beyond the first page and retains scoped counts', t => {
  const devices = Array.from({ length: 20 }, (_, index) => device(
    `pc-${String(index).padStart(2, '0')}`, index + 1,
  ))
  const selected = device(`zA_-${'9'.repeat(60)}`, 21)
  const f = fixture(t, [...devices, selected])
  const registry = f.open()
  report(registry, selected, 1, observation())

  const page = read(registry)
  assert.deepEqual(page.items, devices.map(installed => row(installed, 'unreported')))
  assert.equal(page.total, 21)
  assert.deepEqual(page.counts, {
    target: 1, previous: 0, unexpected: 0, unreported: 20, stale: 0, suspended: 0, outage: 0,
  })
  assert.deepEqual(read(registry, `device=${selected.id}`), {
    ...page, device: selected.id, matched: 1, offset: 0, items: [row(selected, 'target', iso())],
  })
  const differentCase = selected.id.toLowerCase()
  assert.deepEqual(read(registry, `device=${differentCase}`), {
    ...page, device: differentCase, matched: 0, offset: 0, items: [],
  })
  const [fullRead, matched, missing] = f.rows('trust_rollout_read_audit')
  assert.deepEqual({ ...matched }, { ...fullRead, offset: 0, returned_count: 1 })
  assert.deepEqual({ ...missing }, { ...fullRead, offset: 0, returned_count: 0 })
  assert.equal(JSON.stringify([matched, missing]).includes(selected.id), false)
})

test('trust rollout rejects invalid device queries and denies viewers before auditing', t => {
  const f = fixture(t)
  const registry = f.open()
  for (const query of [
    'device', 'device=', 'device=%20pc', 'device=pc+', 'device=pc%0A', 'device=pc%00',
    'device=%ED%95%9C', 'device=pc%2Fother', `device=${'a'.repeat(65)}`,
    'device=pc&device=pc', 'device=pc&device=other', 'device=pc&unknown=1',
    'device=pc&status=target', 'device=pc&status=',
    'device=pc&offset=0', 'offset=20&device=pc', 'device=pc&offset=',
  ]) assert.throws(() => read(registry, query), invalidQuery, query)
  assert.throws(() => read(registry, 'device=pc', { ...viewer, role: 'admin' }), forbidden)
  assert.deepEqual(f.rows('trust_rollout_read_audit'), [])
})

test('trust rollout gives the same empty result for absent and out-of-scope devices', t => {
  const remote = device('remote', 2, 's2')
  const f = fixture(t, [pc, remote])
  const original = f.open()
  report(original, remote, 1, observation())
  assert.equal(read(original, 'device=remote').matched, 1)

  const current = f.open({ devices: [pc], sites: [{ id: 's1', label: 's1' }] })
  const page = read(current)
  assert.equal(page.total, 1)
  assert.equal(page.counts.target, 0)
  assert.equal(page.counts.unreported, 1)
  for (const id of ['remote', 'absent']) {
    assert.deepEqual(read(current, `device=${id}`), {
      ...page, device: id, matched: 0, offset: 0, items: [],
    })
  }
  const [outsideScope, absent] = f.rows('trust_rollout_read_audit').slice(-2)
  assert.deepEqual(outsideScope, absent)
  assert.equal(outsideScope.returned_count, 0)
})
