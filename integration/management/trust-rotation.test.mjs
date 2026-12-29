import assert from 'node:assert/strict'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { device, fixture, observation, pc, report, rollout, time, unavailable } from './tests/trust-rollout-fixture.mjs'
import { openTrustEvidence } from './trust-evidence.mjs'
import { openTrustRevocationStore } from './trust-revocation-store.mjs'
import { createTrustRotation } from './trust-rotation.mjs'

const organizationId = rollout.organizationId
const remote = device('remote', 2, 's2')
const next = { ...rollout, revision: rollout.revision + 1,
  previousKeyId: rollout.targetKeyId, targetKeyId: 'c'.repeat(32) }
const ack = observation(next.targetKeyId, { revision: next.revision })

function setup(t, devices = [pc, remote]) {
  const f = fixture(t, devices)
  const registryPath = f.db.location()
  const evidencePath = join(dirname(registryPath), 'evidence.sqlite')
  const revocationPath = join(dirname(registryPath), 'revocations.sqlite')
  f.open()
  const evidence = openTrustEvidence(evidencePath, organizationId)
  evidence.append({ ...rollout, retiredKeyIds: [] })
  const registry = f.open({ trustRollout: next })
  evidence.append({ ...next, retiredKeyIds: [rollout.previousKeyId] })
  evidence.close()
  openTrustRevocationStore(revocationPath, organizationId).close()
  const options = { organizationId, registryPath, evidencePath, revocationPath }
  return {
    ...f, registry, evidencePath, options,
    rotation: overrides => createTrustRotation({ ...options, ...overrides }),
    snapshot: () => ({ organizationId, hosts: f.rows('assignment').map(
      ({ id, site, binding, generation }) => ({ id, site, binding, generation, connected: true }),
    ) }),
  }
}

test('mixed sites require all active target reports including disconnected hosts', t => {
  const f = setup(t)
  const snapshot = f.snapshot()
  snapshot.hosts.find(host => host.id === remote.id).connected = false
  const rotation = f.rotation({ readAuthoritativeSnapshot: () => snapshot })
  report(f.registry, pc, 1, ack)
  report(f.registry, remote, 1, { ...ack, keyId: next.previousKeyId })
  assert.throws(rotation.revoke, unavailable)
  report(f.registry, remote, 2, ack)
  report(f.registry, remote, 3)
  assert.throws(rotation.revoke, unavailable)
  report(f.registry, remote, 4, ack)
  assert.equal(rotation.revoke(), true)
  assert.equal(rotation.revoke(), false)
  const state = rotation.status()
  assert.deepEqual(state.pendingTermination, [pc.id])
  assert.equal(state.enrollment.blocked, true)
  assert.equal(state.pendingApprovals.blocked, true)
  assert.equal(state.revocation.revokedKeyId, rollout.previousKeyId)
})

test('snapshot must account for every registry binding exactly once', t => {
  const f = setup(t)
  for (const installed of [pc, remote]) report(f.registry, installed, 1, ack)
  const { hosts } = f.snapshot()
  for (const entries of [
    [], [hosts[0]], [hosts[0], hosts[0]],
    [hosts[0], { ...hosts[1], generation: hosts[1].generation + 1 }],
    [hosts[0], { ...hosts[1], binding: hosts[0].binding }],
    [hosts[0], { ...hosts[1], site: 's1' }],
    [...hosts, { ...hosts[1], id: 'unregistered' }],
  ]) {
    const rotation = f.rotation({ readAuthoritativeSnapshot: () => ({ organizationId, hosts: entries }) })
    assert.throws(rotation.revoke, unavailable)
  }
  assert.equal(f.rotation().status().active, false)
})

test('stale, future and replaced-generation reports do not authorize revocation', t => {
  const f = setup(t, [pc])
  report(f.registry, pc, 1, ack)
  const rotation = f.rotation()
  f.clock(time - 1)
  assert.throws(rotation.revoke, unavailable)
  f.clock(time + 180_001)
  assert.throws(rotation.revoke, unavailable)
  f.clock(time)
  const replacement = device(pc.id, 9, pc.site, pc.generation + 1)
  const registry = f.open({ trustRollout: next, devices: [replacement] })
  assert.throws(rotation.revoke, unavailable)
  report(registry, replacement, 1, ack)
  assert.equal(rotation.revoke(), true)
})

test('registry and evidence writers lose the lock during validation and snapshot drift aborts', t => {
  const f = setup(t, [pc])
  report(f.registry, pc, 1, ack)
  const otherEvidence = new DatabaseSync(f.evidencePath)
  try {
    let reads = 0
    const rotation = f.rotation({ readAuthoritativeSnapshot() {
      reads++
      assert.throws(() => f.db.exec('BEGIN IMMEDIATE'), /locked/)
      assert.throws(() => otherEvidence.exec('BEGIN IMMEDIATE'), /locked/)
      const snapshot = f.snapshot()
      snapshot.hosts[0].connected = reads === 1
      return snapshot
    } })
    assert.throws(rotation.revoke, unavailable)
    assert.equal(reads, 2)
    assert.equal(f.rotation().status().active, false)
    assert.equal(f.rotation().revoke(), true)
  } finally {
    otherEvidence.close()
  }
})

test('an unexpected key, a suspended reporter and a site outage each block append', t => {
  const f = setup(t)
  report(f.registry, pc, 1, ack)
  report(f.registry, remote, 1, { ...ack, keyId: 'e'.repeat(32) })
  const rotation = f.rotation()
  assert.throws(rotation.revoke, unavailable)
  report(f.registry, remote, 2, ack)
  f.db.prepare('INSERT INTO report_control VALUES (?, ?, 1, 1)').run(remote.id, remote.generation)
  assert.throws(rotation.revoke, unavailable)
  f.db.prepare('DELETE FROM report_control').run()
  f.db.prepare('UPDATE site_review_outage SET active = 1 WHERE site = ?').run(remote.site)
  assert.throws(rotation.revoke, unavailable)
  f.db.prepare('UPDATE site_review_outage SET active = 0 WHERE site = ?').run(remote.site)
  assert.equal(rotation.revoke(), true)
})
