import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createRegistry } from './registry.mjs'
import { admin, pc, rollout, unavailable } from './tests/trust-rollout-fixture.mjs'
import { recoverTrustLedger, recordRecoveredHostTermination } from './trust-ledger-recovery.mjs'
import { openTrustRevocationStore } from './trust-revocation-store.mjs'

test('recovery requires current evidence and keeps organization and generation boundaries', t => {
  const directory = mkdtempSync(join(tmpdir(), 'rete-trust-isolation-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  const { organizationId } = rollout
  const registryPath = join(directory, 'registry.sqlite')
  const config = {
    db: registryPath, organization: { id: organizationId, label: 'Fleet' },
    sites: [{ id: pc.site, label: 'Site' }], devices: [pc], members: [admin], trustRollout: rollout,
  }
  createRegistry(config).close()
  const foreignPath = join(directory, 'foreign.sqlite')
  createRegistry({
    ...config, db: foreignPath, organization: { id: 'other', label: 'Other' },
    trustRollout: { ...rollout, organizationId: 'other' },
  }).close()
  const store = openTrustRevocationStore(join(directory, 'candidate.sqlite'), organizationId)
  const trustedRevocations = openTrustRevocationStore(join(directory, 'trusted.sqlite'), organizationId)
  try {
    const revokedKeyId = 'e'.repeat(32)
    const record = { organizationId, revision: rollout.revision, revokedKeyId }
    store.record(record)
    trustedRevocations.record(record)
    const checkpoint = { ...rollout, retiredKeyIds: [revokedKeyId] }
    const evidence = { trustCheckpointProvider: () => checkpoint }
    const generation = pc.generation + 1
    const hosts = [{ organizationId, id: pc.id, generation, connected: true }]
    const options = { registryPath, organizationId, evidence, trustedRevocations, store, hosts }
    for (const candidate of [
      { evidence: {} },
      { evidence: { trustCheckpointProvider: () => Promise.resolve(checkpoint) } },
      { evidence: { trustCheckpointProvider: () => ({ ...checkpoint, organizationId: 'other' }) } },
      { evidence: { trustCheckpointProvider: () => ({ ...checkpoint, revision: rollout.revision - 1 }) } },
      { evidence: { trustCheckpointProvider: () => ({ ...checkpoint, previousKeyId: 'f'.repeat(32) }) } },
      { trustedRevocations: store },
      { store: { ...store, organizationId: 'other' } },
      { organizationId: 'other' },
      { registryPath: foreignPath },
    ]) assert.throws(() => recoverTrustLedger({ ...options, ...candidate }), unavailable)

    const ack = { organizationId, deviceId: pc.id, generation, revision: rollout.revision }
    store.confirm({ ...ack, generation: pc.generation })
    assert.deepEqual(recoverTrustLedger(options).pendingTermination, [pc.id])
    for (const [candidate, status] of [
      [{ ...ack, organizationId: 'other' }, 'foreign'],
      [{ ...ack, generation: pc.generation }, 'stale'],
      [{ ...ack, revision: rollout.revision - 1 }, 'stale'],
    ]) assert.equal(recordRecoveredHostTermination(options, candidate).status, status)
    assert.deepEqual(store.confirmations(), [{ ...ack, generation: pc.generation }])
    assert.equal(recordRecoveredHostTermination(options, ack).status, 'matched')
    const { status, recovery } = recordRecoveredHostTermination(options, ack)
    assert.equal(status, 'duplicate')
    assert.equal(recovery.terminationComplete, true)
    assert.equal(recovery.pendingApprovals.blocked, true)
  } finally {
    trustedRevocations.close()
    store.close()
  }
})
