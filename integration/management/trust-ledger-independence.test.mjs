import assert from 'node:assert/strict'
import { linkSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createRegistry } from './registry.mjs'
import { admin, pc, rollout, unavailable } from './tests/trust-rollout-fixture.mjs'
import { recoverTrustLedger, recordRecoveredHostTermination } from './trust-ledger-recovery.mjs'
import { openTrustRevocationStore } from './trust-revocation-store.mjs'

test('recovery requires independent storage for trusted and restored ledgers', t => {
  const directory = mkdtempSync(join(tmpdir(), 'rete-recovery-write-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  const { organizationId } = rollout
  const registryPath = join(directory, 'registry.sqlite')
  const candidatePath = join(directory, 'candidate.sqlite')
  createRegistry({
    db: registryPath, organization: { id: organizationId, label: 'Fleet' },
    sites: [{ id: pc.site, label: 'Site' }], devices: [pc], members: [admin], trustRollout: rollout,
  }).close()
  const trusted = join(directory, 'trusted.sqlite')
  const trustedRevocations = openTrustRevocationStore(trusted, organizationId)
  t.after(() => trustedRevocations.close())
  const record = { organizationId, revision: rollout.revision, revokedKeyId: 'e'.repeat(32) }
  trustedRevocations.record(record)
  const checkpoint = { ...rollout, retiredKeyIds: [record.revokedKeyId] }
  const options = {
    registryPath, organizationId, trustedRevocations,
    evidence: { trustCheckpointProvider: () => checkpoint },
    hosts: [{ organizationId, id: pc.id, generation: pc.generation, connected: true }],
  }
  const ack = { organizationId, deviceId: pc.id, generation: pc.generation, revision: record.revision }
  const alias = join(directory, 'alias.sqlite')
  const hardLink = join(directory, 'hard.sqlite')
  symlinkSync(trusted, alias)
  linkSync(trusted, hardLink)
  for (const path of [trusted, alias, hardLink]) {
    const store = openTrustRevocationStore(path, organizationId)
    try {
      assert.throws(() => recoverTrustLedger({ ...options, store }), unavailable)
      assert.throws(() => recordRecoveredHostTermination({ ...options, store }, ack), unavailable)
    } finally {
      store.close()
    }
  }
  const store = openTrustRevocationStore(candidatePath, organizationId)
  try {
    store.record(record)
    assert.throws(() => recoverTrustLedger({ ...options, store: { ...store } }), unavailable)
    assert.deepEqual(recoverTrustLedger({ ...options, store }).pendingTermination, [pc.id])
    assert.equal(recordRecoveredHostTermination({ ...options, store }, ack).status, 'matched')
    assert.deepEqual(trustedRevocations.confirmations(), [])
  } finally {
    store.close()
  }
})
