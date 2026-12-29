import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { createRegistry } from './registry.mjs'
import { admin, pc, rollout, unavailable } from './tests/trust-rollout-fixture.mjs'
import { recoverTrustLedger, recordRecoveredHostTermination } from './trust-ledger-recovery.mjs'
import { openTrustRevocationStore } from './trust-revocation-store.mjs'

test('failed termination write stays pending after reopening the candidate ledger', t => {
  const directory = mkdtempSync(join(tmpdir(), 'rete-recovery-write-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  const { organizationId } = rollout
  const registryPath = join(directory, 'registry.sqlite')
  const candidatePath = join(directory, 'candidate.sqlite')
  createRegistry({
    db: registryPath, organization: { id: organizationId, label: 'Fleet' },
    sites: [{ id: pc.site, label: 'Site' }], devices: [pc], members: [admin], trustRollout: rollout,
  }).close()
  const trustedRevocations = openTrustRevocationStore(join(directory, 'trusted.sqlite'), organizationId)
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
  function withCandidate(operation) {
    const store = openTrustRevocationStore(candidatePath, organizationId)
    try {
      return operation({ ...options, store })
    } finally {
      store.close()
    }
  }
  function changeTrigger(sql) {
    const db = new DatabaseSync(candidatePath)
    try {
      db.exec(sql)
    } finally {
      db.close()
    }
  }
  withCandidate(({ store }) => store.record(record))
  changeTrigger(`
    CREATE TRIGGER reject_confirmation BEFORE INSERT ON trust_host_termination
    BEGIN SELECT RAISE(ABORT, 'Synthetic write failure'); END
  `)
  withCandidate(current => assert.throws(() => recordRecoveredHostTermination(current, ack), unavailable))
  withCandidate(current => {
    assert.deepEqual(current.store.confirmations(), [])
    assert.deepEqual(recoverTrustLedger(current).pendingTermination, [pc.id])
  })

  changeTrigger('DROP TRIGGER reject_confirmation')
  withCandidate(current => {
    assert.equal(recordRecoveredHostTermination(current, ack).status, 'matched')
  })
  withCandidate(current => {
    assert.equal(recoverTrustLedger(current).termination, 'complete')
    let reads = 0
    const evidence = { trustCheckpointProvider: () => ++reads === 1 ? checkpoint : undefined }
    assert.throws(() => recoverTrustLedger({ ...current, evidence }), unavailable)
  })
})
