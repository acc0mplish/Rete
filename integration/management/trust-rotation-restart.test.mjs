import assert from 'node:assert/strict'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { device, fixture, observation, pc, report, rollout, unavailable } from './tests/trust-rollout-fixture.mjs'
import { openTrustEvidence } from './trust-evidence.mjs'
import { openTrustRevocationStore } from './trust-revocation-store.mjs'
import { createTrustRotation } from './trust-rotation.mjs'

const organizationId = rollout.organizationId
const next = { ...rollout, revision: rollout.revision + 1,
  previousKeyId: rollout.targetKeyId, targetKeyId: 'c'.repeat(32) }
const receipt = { organizationId, revision: next.revision, deviceId: pc.id, generation: pc.generation }

function setup(t, { prior = true, priorRetired = [] } = {}) {
  const f = fixture(t)
  const registryPath = f.db.location()
  const evidencePath = join(dirname(registryPath), 'evidence.sqlite')
  const revocationPath = join(dirname(registryPath), 'revocations.sqlite')
  f.open()
  const registry = f.open({ trustRollout: next })
  const evidence = openTrustEvidence(evidencePath, organizationId)
  try {
    if (prior) evidence.append({ ...rollout, retiredKeyIds: priorRetired })
    evidence.append({ ...next, retiredKeyIds: [...priorRetired, rollout.previousKeyId] })
  } finally {
    evidence.close()
  }
  openTrustRevocationStore(revocationPath, organizationId).close()
  report(registry, pc, 1, observation(next.targetKeyId, { revision: next.revision }))
  return {
    ...f, revocationPath,
    openRotation: options => createTrustRotation({
      registryPath, evidencePath, revocationPath, organizationId, terminationIssuer: 'synthetic',
      ...options,
    }),
  }
}

test('withdrawal before append blocks revocation even when target reports had arrived', t => {
  const f = setup(t)
  f.open({ trustRollout: undefined })
  assert.throws(f.openRotation().revoke, unavailable)
  assert.equal(f.openRotation().status().active, false)
  f.open({ trustRollout: next })
  assert.throws(f.openRotation().revoke, unavailable)
})

test('restart and withdrawal preserve pending, confirmed and replaced host states', t => {
  const f = setup(t)
  assert.equal(f.openRotation().revoke(), true)
  f.open({ trustRollout: undefined })
  assert.deepEqual(f.openRotation().status().pendingTermination, [pc.id])
  assert.throws(f.openRotation().revoke, unavailable)
  for (const change of [{ issuer: 'other' }, { revokedKeyId: next.targetKeyId }, { binding: 'other' }]) {
    const rotation = f.openRotation({ readTrustedTermination: expected => ({ ...expected, ...change }) })
    assert.throws(() => rotation.confirm(receipt), unavailable)
    assert.deepEqual(rotation.status().pendingTermination, [pc.id])
  }
  const readTrustedTermination = expected => ({ ...expected })
  assert.throws(() => f.openRotation().confirm(receipt), unavailable)
  assert.equal(f.openRotation({ readTrustedTermination }).confirm(receipt), 'matched')
  const restored = f.openRotation({ readTrustedTermination })
  assert.equal(restored.confirm(receipt), 'duplicate')
  assert.equal(restored.status().terminationComplete, true)
  assert.equal(restored.status().enrollment.blocked, true)
  const replacement = device(pc.id, 2, pc.site, pc.generation + 1)
  f.open({ trustRollout: undefined, devices: [replacement] })
  assert.throws(() => restored.confirm(receipt), unavailable)
  assert.deepEqual(restored.status().pendingTermination, [pc.id])
  assert.equal(restored.confirm({ ...receipt, generation: replacement.generation }), 'matched')
  assert.equal(f.openRotation().status().terminationComplete, true)
})

test('missing predecessor fails closed', t => {
  const f = setup(t, { prior: false })
  assert.throws(f.openRotation().revoke, unavailable)
})

test('missing prior revocation fails closed until trusted history is restored', t => {
  const earlier = 'd'.repeat(32)
  const f = setup(t, { priorRetired: [earlier] })
  assert.throws(f.openRotation().revoke, unavailable)
  assert.throws(f.openRotation().status, unavailable)
  const store = openTrustRevocationStore(f.revocationPath, organizationId)
  try {
    assert.deepEqual(store.revocations(), [])
    store.record({ organizationId, revision: rollout.revision, revokedKeyId: earlier })
    assert.equal(f.openRotation().revoke(), true)
    assert.deepEqual(store.revocations().map(row => row.revokedKeyId), [earlier, rollout.previousKeyId])
  } finally {
    store.close()
  }
})
