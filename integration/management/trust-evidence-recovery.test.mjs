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

const first = { ...rollout, retiredKeyIds: [] }
const nextRollout = {
  ...rollout, revision: rollout.revision + 1,
  previousKeyId: rollout.targetKeyId, targetKeyId: 'c'.repeat(32),
}
const second = { ...nextRollout, retiredKeyIds: [rollout.previousKeyId] }

function setup(t) {
  const directory = mkdtempSync(join(tmpdir(), 'rete-trust-evidence-recovery-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  return {
    evidencePath: join(directory, 'evidence.sqlite'),
    config: {
      db: join(directory, 'registry.sqlite'),
      organization: { id: rollout.organizationId, label: 'Fleet' },
      sites: [{ id: 's1', label: 'Site' }], devices: [pc], members: [admin], trustRollout: rollout,
    },
  }
}

test('reopened evidence accepts a current registry and rejects a restored registry DB', t => {
  const { config, evidencePath } = setup(t)
  createRegistry(config).close()
  const backup = readFileSync(config.db)
  const current = { ...config, trustRollout: nextRollout }
  const ledger = openTrustEvidence(evidencePath, rollout.organizationId)
  try {
    ledger.append(first)
    createRegistry(config, ledger).close()
    createRegistry(current, ledger).close()
    ledger.append(second)
  } finally {
    ledger.close()
  }

  const reopened = openTrustEvidence(evidencePath, rollout.organizationId)
  try {
    createRegistry(current, reopened).close()
    assert.equal(readTrustCheckpoint(reopened, rollout.organizationId).revision, second.revision)
    const evidenceBytes = readFileSync(evidencePath)
    writeFileSync(config.db, backup)
    assert.throws(() => createRegistry(current, reopened), unavailable)
    assert.deepEqual(readFileSync(config.db), backup)
    assert.deepEqual(readFileSync(evidencePath), evidenceBytes)
    assert.equal(readTrustCheckpoint(reopened, rollout.organizationId).revision, second.revision)
  } finally {
    reopened.close()
  }
})

test('failure after SQLite inserts a row rolls back before readers and reopen can see it', t => {
  const { evidencePath } = setup(t)
  const ledger = openTrustEvidence(evidencePath, rollout.organizationId)
  try {
    ledger.append(first)
    const writer = new DatabaseSync(evidencePath)
    try {
      // FAIL leaves earlier changes from the statement in the transaction.
      writer.exec(`
        CREATE TRIGGER fail_append AFTER INSERT ON trust_evidence
        BEGIN SELECT RAISE(FAIL, 'synthetic append failure'); END;
      `)
      assert.throws(() => ledger.append(second), /synthetic append failure/)
      assert.equal(readTrustCheckpoint(ledger, rollout.organizationId).revision, first.revision)
      assert.equal(writer.prepare('SELECT count(*) AS count FROM trust_evidence').get().count, 1)
      writer.exec('DROP TRIGGER fail_append')
    } finally {
      writer.close()
    }
  } finally {
    ledger.close()
  }

  const reopened = openTrustEvidence(evidencePath, rollout.organizationId)
  try {
    const checkpoint = readTrustCheckpoint(reopened, rollout.organizationId)
    assert.equal(checkpoint.revision, first.revision)
    assert.deepEqual(checkpoint.retired, new Set())
    assert.equal(reopened.append(second), true)
    const advanced = readTrustCheckpoint(reopened, rollout.organizationId)
    assert.equal(advanced.revision, second.revision)
    assert.deepEqual(advanced.retired, new Set(second.retiredKeyIds))
  } finally {
    reopened.close()
  }
})
