import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { createRegistry } from './registry.mjs'
import { readTrustCheckpoint } from './registry/trust-checkpoint.mjs'
import { admin, pc, rollout, unavailable } from './tests/trust-rollout-fixture.mjs'
import { openTrustEvidence } from './trust-evidence.mjs'
import {
  applyHostTermination, classifyHostTermination, evaluateTrustRevocation, reconcileTrustRevocation,
} from './trust-revocation.mjs'
import { openTrustRevocationStore } from './trust-revocation-store.mjs'

const organizationId = rollout.organizationId
const first = { ...rollout, retiredKeyIds: [] }
const nextRollout = {
  ...rollout, revision: rollout.revision + 1,
  previousKeyId: rollout.targetKeyId, targetKeyId: 'c'.repeat(32),
}
const second = { ...nextRollout, retiredKeyIds: [rollout.previousKeyId] }
const revocation = {
  organizationId, revision: nextRollout.revision, revokedKeyId: rollout.previousKeyId,
}

function setup(t) {
  const directory = mkdtempSync(join(tmpdir(), 'rete-trust-revocation-restore-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  const config = {
    db: join(directory, 'registry.sqlite'),
    organization: { id: organizationId, label: 'Fleet' },
    sites: [{ id: 's1', label: 'Site' }], devices: [pc], members: [admin],
    trustRollout: rollout,
  }
  return {
    config,
    evidencePath: join(directory, 'evidence.sqlite'),
    revocationPath: join(directory, 'revocations.sqlite'),
  }
}

function withDatabase(path, operation) {
  const db = new DatabaseSync(path)
  try {
    return operation(db)
  } finally {
    db.close()
  }
}

test('restored old registry DB is detected against checkpoint and independent revocation store', t => {
  const { config, evidencePath, revocationPath } = setup(t)
  const ledger = openTrustEvidence(evidencePath, organizationId)
  const store = openTrustRevocationStore(revocationPath, organizationId)
  try {
    createRegistry(config).close()
    assert.equal(ledger.append(first), true)
    createRegistry(config, ledger).close()
    const backup = readFileSync(config.db)
    const current = { ...config, trustRollout: nextRollout }
    createRegistry(current, ledger).close()
    assert.throws(() => ledger.append({ ...second, retiredKeyIds: [] }), /Invalid trust evidence transition/)
    assert.equal(readTrustCheckpoint(ledger, organizationId).revision, rollout.revision)
    assert.equal(ledger.append(second), true)
    assert.equal(store.record(revocation), true)
    const checkpoint = readTrustCheckpoint(ledger, organizationId)
    assert.equal(checkpoint.revision, nextRollout.revision)
    const surviving = withDatabase(config.db, db =>
      reconcileTrustRevocation(db, organizationId, checkpoint, store))
    assert.equal(surviving.revision, nextRollout.revision)
    assert.deepEqual(surviving.revocation, revocation)
    assert.throws(() => withDatabase(config.db, db =>
      reconcileTrustRevocation(db, organizationId, undefined, store)), unavailable)
    assert.throws(() => withDatabase(config.db, db =>
      reconcileTrustRevocation(db, organizationId, checkpoint, {
        ...store, latest: () => ({ ...revocation, organizationId: 'other' }),
      })), unavailable)

    const evidenceBefore = readFileSync(evidencePath)
    assert.throws(() => withDatabase(config.db, db =>
      reconcileTrustRevocation(db, 'other', checkpoint, store)), unavailable)
    assert.throws(() => withDatabase(config.db, db =>
      reconcileTrustRevocation(db, organizationId, { ...checkpoint, organizationId: 'other' }, store)),
    unavailable)
    assert.throws(() => withDatabase(config.db, db =>
      reconcileTrustRevocation(db, organizationId, checkpoint, { ...store, organizationId: 'other' })),
    unavailable)

    writeFileSync(config.db, backup)
    assert.throws(() => withDatabase(config.db, db =>
      reconcileTrustRevocation(db, organizationId, checkpoint, store)), unavailable)
    assert.throws(() => withDatabase(config.db, db =>
      reconcileTrustRevocation(db, organizationId, undefined, store)), unavailable)
    assert.deepEqual(readFileSync(config.db), backup)
    assert.deepEqual(readFileSync(evidencePath), evidenceBefore)
    assert.deepEqual(store.latest(), revocation)
    assert.throws(() => store.record({
      organizationId, revision: rollout.revision, revokedKeyId: 'd'.repeat(32),
    }), /rollback/)
  } finally {
    store.close()
    ledger.close()
  }
})

test('two rotations require evidence for both revoked keys even when the latest matches', t => {
  const { config, evidencePath, revocationPath } = setup(t)
  const ledger = openTrustEvidence(evidencePath, organizationId)
  const store = openTrustRevocationStore(revocationPath, organizationId)
  const third = { organizationId, revision: second.revision + 1,
    previousKeyId: second.targetKeyId, targetKeyId: 'd'.repeat(32) }
  const latest = { organizationId, revision: third.revision, revokedKeyId: second.previousKeyId }
  try {
    createRegistry(config).close()
    ledger.append(first)
    createRegistry({ ...config, trustRollout: nextRollout }, ledger).close()
    ledger.append(second)
    store.record(revocation)
    createRegistry({ ...config, trustRollout: third }, ledger).close()
    ledger.append({ ...third, retiredKeyIds: [revocation.revokedKeyId, latest.revokedKeyId] })
    store.record(latest)
    const reconcile = checkpoint => withDatabase(config.db, db =>
      reconcileTrustRevocation(db, organizationId, checkpoint, store))
    assert.deepEqual(reconcile(readTrustCheckpoint(ledger, organizationId)).revocation, latest)
    assert.throws(() => reconcile({ ...third, retiredKeyIds: [latest.revokedKeyId] }), unavailable)
  } finally {
    store.close()
    ledger.close()
  }
})

test('old and foreign confirmations do not clear missing host acknowledgement after restore', t => {
  const { revocationPath } = setup(t)
  const store = openTrustRevocationStore(revocationPath, organizationId)
  try {
    assert.equal(store.record(revocation), true)
    const hosts = [{ organizationId, id: pc.id, generation: pc.generation, connected: true }]
    const context = () => ({
      organizationId, checkpoint: second, revocations: store.revocations(),
      hosts, confirmations: store.confirmations(),
    })
    assert.equal(evaluateTrustRevocation(context()).termination, 'pending-termination')
    const oldAck = {
      organizationId, deviceId: pc.id, generation: pc.generation, revision: rollout.revision,
    }
    assert.equal(classifyHostTermination(oldAck, context()), 'stale')
    assert.equal(applyHostTermination(store, oldAck, context()), 'stale')
    assert.deepEqual(store.confirmations(), [])
    assert.equal(evaluateTrustRevocation(context()).termination, 'pending-termination')
    const matching = { ...oldAck, revision: nextRollout.revision }
    assert.equal(classifyHostTermination({ ...matching, organizationId: 'other' }, context()), 'foreign')
    assert.equal(applyHostTermination(store, { ...matching, organizationId: 'other' }, context()), 'foreign')
    assert.equal(classifyHostTermination({ ...matching, generation: pc.generation + 1 }, context()), 'stale')
    assert.equal(applyHostTermination(store, matching, context()), 'matched')
    assert.equal(classifyHostTermination(matching, context()), 'duplicate')
    const complete = evaluateTrustRevocation(context())
    assert.equal(complete.termination, 'complete')
    assert.equal(complete.terminationComplete, true)
    assert.deepEqual(complete.hosts, [{
      id: pc.id, generation: pc.generation, status: 'terminated',
    }])
  } finally {
    store.close()
  }
})

test('revocation records ahead of the checkpoint or retired set fail reconciliation', t => {
  const { config, evidencePath, revocationPath } = setup(t)
  const ledger = openTrustEvidence(evidencePath, organizationId)
  try {
    createRegistry(config).close()
    assert.equal(ledger.append(first), true)
    createRegistry(config, ledger).close()
    const checkpoint = readTrustCheckpoint(ledger, organizationId)
    const aheadPath = join(revocationPath, '..', 'ahead.sqlite')
    const ahead = openTrustRevocationStore(aheadPath, organizationId)
    try {
      assert.equal(ahead.record(revocation), true)
      assert.throws(() => withDatabase(config.db, db =>
        reconcileTrustRevocation(db, organizationId, checkpoint, ahead)), unavailable)
    } finally {
      ahead.close()
    }
    const unretiredPath = join(revocationPath, '..', 'unretired.sqlite')
    const unretired = openTrustRevocationStore(unretiredPath, organizationId)
    try {
      assert.equal(unretired.record({
        organizationId, revision: rollout.revision, revokedKeyId: revocation.revokedKeyId,
      }), true)
      assert.throws(() => withDatabase(config.db, db =>
        reconcileTrustRevocation(db, organizationId, checkpoint, unretired)), unavailable)
    } finally {
      unretired.close()
    }
  } finally {
    ledger.close()
  }
})
