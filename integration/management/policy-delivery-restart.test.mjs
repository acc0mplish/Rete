import assert from 'node:assert/strict'
import test from 'node:test'
import { fixture, forbidden, stale, start } from './policy-delivery-fixture.mjs'

const scope = ['owner', 'reviewer', 'pc1', 7]

test('restart preserves acceptance and a higher restoration permanently supersedes older outstanding delivery', t => {
  const f = fixture(t)
  const first = f.publish(1)
  const initial = f.delivery.deliver(...scope, 1)
  f.restart()
  assert.equal(f.delivery.outstanding(...scope, 1).acceptedAt, initial.acceptedAt)
  assert.deepEqual(f.delivery.deliver(...scope, 1), initial)

  const second = f.publish(2, 'approval_required')
  assert.throws(() => f.delivery.outstanding(...scope, 1), stale)
  f.delivery.deliver(...scope, 2)
  const restored = f.publish(3, 'deny', 1)
  for (const prior of [first, second]) {
    const { version } = prior.manifest
    assert.throws(() => f.delivery.outstanding(...scope, version), stale)
    assert.throws(() => f.delivery.acknowledge(...scope, version, prior.digest), stale)
  }
  f.time(start + 5)
  const latest = f.delivery.deliver(...scope, 3)
  assert.equal(latest.decision, initial.decision)
  assert.equal(latest.acceptedAt, start + 5)
  f.restart()
  assert.deepEqual(f.delivery.deliver(...scope, 3), latest)
  for (const version of [1, 2]) {
    assert.throws(() => f.delivery.deliver(...scope, version), stale)
    assert.throws(() => f.delivery.outstanding(...scope, version), stale)
  }
  const receipt = f.delivery.acknowledge(...scope, 3, restored.digest)
  f.restart()
  assert.deepEqual(f.delivery.acknowledge(...scope, 3, restored.digest), receipt)
  assert.equal(f.delivery.outstanding(...scope, 3), null)
})

test('restart rechecks membership and active installation even with saved acceptance', t => {
  const f = fixture(t)
  const { digest } = f.publish(1)
  f.delivery.deliver(...scope, 1)
  f.replaceDevice()
  assert.throws(() => f.delivery.acknowledge(...scope, 1, digest), stale)
  assert.throws(() => f.delivery.deliver('owner', 'reviewer', 'pc1', 8, 1), stale)
  f.publish(2)
  const nextScope = ['owner', 'reviewer', 'pc1', 8]
  assert.equal(f.delivery.deliver(...nextScope, 2).generation, 8)
  f.demoteReviewer()
  assert.throws(() => f.delivery.outstanding(...nextScope, 2), forbidden)
})

test('first acceptance after registry restart requires a newly published edit token', t => {
  const f = fixture(t)
  f.publish(1)
  f.restart()
  assert.throws(() => f.delivery.deliver(...scope, 1), stale)
  f.publish(2)
  assert.equal(f.delivery.deliver(...scope, 2).version, 2)
})
