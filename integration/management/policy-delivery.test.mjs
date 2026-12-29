import assert from 'node:assert/strict'
import test from 'node:test'
import { fixture, forbidden, stale, start } from './policy-delivery-fixture.mjs'

const scope = ['owner', 'reviewer', 'pc1', 7]
const count = (db, table) => db.prepare(`SELECT count(*) AS n FROM main.policy_delivery_${table}`).get().n

test('delivery needs a published release, live approval actors and the exact target generation', t => {
  const f = fixture(t)
  const { delivery, db } = f
  f.request(1)
  assert.throws(() => delivery.deliver(...scope, 1), { status: 404, code: 'policy-release-not-found' })
  assert.throws(() => delivery.deliver(...scope, { manifest: { version: 1 } }),
    { status: 400, code: 'invalid-policy-delivery' })
  const published = f.publish(2)

  for (const args of [['owner', 'reviewer', 'pc2', 7], ['owner', 'reviewer', 'pc1', 8]]) {
    assert.throws(() => delivery.deliver(...args, 2), stale)
  }
  for (const reviewer of ['owner', 'alternate', 'viewer', 'missing']) {
    assert.throws(() => delivery.deliver('owner', reviewer, 'pc1', 7, 2), forbidden)
  }
  const reviewerGrant = f.grants.get('reviewer')
  for (const change of [{ organizationId: 'other' }, { expiresAt: start }, { source: 'remote-session' }]) {
    f.grants.set('reviewer', { ...reviewerGrant, ...change })
    assert.throws(() => delivery.deliver(...scope, 2), forbidden)
  }
  f.grants.set('reviewer', reviewerGrant)
  assert.throws(() => delivery.acknowledge(...scope, 2, published.digest), stale)
  assert.equal(count(db, 'acceptance'), 0)
  assert.equal(count(db, 'acknowledgement'), 0)

  const envelope = delivery.deliver(...scope, 2)
  assert.deepEqual(envelope, {
    organizationId: 'org', deviceId: 'pc1', generation: 7, version: 2, digest: published.digest,
    acceptedAt: start, acknowledgedAt: null, module: 'terminal', decision: 'deny', expiresAt: start + 100,
  })
  assert.deepEqual(delivery.deliver(...scope, 2), envelope)
  assert.throws(() => delivery.acknowledge(...scope, 2, 'f'.repeat(64)), stale)
  f.grants.delete('reviewer')
  assert.throws(() => delivery.acknowledge(...scope, 2, published.digest), forbidden)
  assert.equal(count(db, 'acknowledgement'), 0)
  f.grants.set('reviewer', reviewerGrant)
  f.time(start + 1)
  const receipt = delivery.acknowledge(...scope, 2, published.digest)
  assert.equal(receipt.acknowledgedAt, start + 1)
  assert.equal(Object.hasOwn(receipt, 'applied'), false)
  assert.deepEqual(delivery.acknowledge(...scope, 2, published.digest), receipt)
  assert.equal(delivery.outstanding(...scope, 2), null)
  assert.equal(count(db, 'acknowledgement'), 1)
})

test('stale target edit versions and expired releases cannot be delivered or acknowledged', t => {
  const f = fixture(t)
  const { digest } = f.publish(1)
  f.delivery.deliver(...scope, 1)
  f.move()
  assert.throws(() => f.delivery.acknowledge(...scope, 1, digest), stale)
  assert.throws(() => f.delivery.outstanding(...scope, 1), stale)
  f.publish(2)
  f.move('Another group')
  assert.throws(() => f.delivery.deliver(...scope, 2), stale)
  f.publish(3)
  f.time(start + 100)
  assert.throws(() => f.delivery.deliver(...scope, 3), stale)
  assert.equal(count(f.db, 'acceptance'), 1)
  assert.equal(count(f.db, 'acknowledgement'), 0)
})

test('failed acceptance or acknowledgement can retry without false evidence', t => {
  const f = fixture(t)
  const { digest } = f.publish(1)
  for (const table of ['acceptance', 'acknowledgement']) {
    const operation = table === 'acceptance' ? () => f.delivery.deliver(...scope, 1)
      : () => f.delivery.acknowledge(...scope, 1, digest)
    f.db.exec(`
      CREATE TRIGGER main.ignore_delivery BEFORE INSERT ON policy_delivery_${table}
      BEGIN SELECT RAISE(IGNORE); END
    `)
    assert.throws(operation, { status: 503, code: 'policy-delivery-unavailable' })
    assert.equal(count(f.db, table), 0)
    f.db.exec('DROP TRIGGER main.ignore_delivery')
    operation()
    assert.equal(count(f.db, table), 1)
  }
})
