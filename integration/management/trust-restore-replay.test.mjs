import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createRegistry } from './registry.mjs'
import { admin, pc, rollout, unavailable } from './tests/trust-rollout-fixture.mjs'
import { openTrustEvidence } from './trust-evidence.mjs'
import { recoverTrustLedger } from './trust-ledger-recovery.mjs'
import { openTrustRevocationStore } from './trust-revocation-store.mjs'

test('reopened recovery rejects old registry and partial ledger copies against independent history', t => {
  const directory = mkdtempSync(join(tmpdir(), 'rete-restore-replay-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  const { organizationId } = rollout
  const registryPath = join(directory, 'registry.sqlite')
  const evidencePath = join(directory, 'evidence.sqlite')
  const trustedPath = join(directory, 'trusted.sqlite')
  const candidatePath = join(directory, 'candidate.sqlite')
  const config = {
    db: registryPath, organization: { id: organizationId, label: 'Fleet' },
    sites: [{ id: pc.site, label: 'Site' }], devices: [pc], members: [admin],
  }
  createRegistry({ ...config, trustRollout: rollout }).close()
  const oldRegistry = readFileSync(registryPath)
  const evidence = openTrustEvidence(evidencePath, organizationId)
  const trusted = openTrustRevocationStore(trustedPath, organizationId)
  const candidate = openTrustRevocationStore(candidatePath, organizationId)
  const first = {
    ...rollout, revision: rollout.revision + 1,
    previousKeyId: rollout.targetKeyId, targetKeyId: 'c'.repeat(32),
  }
  const latest = {
    ...first, revision: first.revision + 1,
    previousKeyId: first.targetKeyId, targetKeyId: 'd'.repeat(32),
  }
  const history = [
    { organizationId, revision: first.revision, revokedKeyId: rollout.previousKeyId },
    { organizationId, revision: latest.revision, revokedKeyId: first.previousKeyId },
  ]
  try {
    evidence.append({ ...rollout, retiredKeyIds: [] })
    createRegistry({ ...config, trustRollout: first }, evidence).close()
    evidence.append({ ...first, retiredKeyIds: [history[0].revokedKeyId] })
    createRegistry({ ...config, trustRollout: latest }, evidence).close()
    evidence.append({ ...latest, retiredKeyIds: history.map(row => row.revokedKeyId) })
    for (const record of history) trusted.record(record)
    candidate.record(history[1])
  } finally {
    candidate.close()
    trusted.close()
    evidence.close()
  }
  const currentRegistry = readFileSync(registryPath)
  const partialLedger = readFileSync(candidatePath)

  function recover() {
    const evidence = openTrustEvidence(evidencePath, organizationId)
    const trustedRevocations = openTrustRevocationStore(trustedPath, organizationId)
    const store = openTrustRevocationStore(candidatePath, organizationId)
    try {
      return recoverTrustLedger({ registryPath, organizationId, evidence, trustedRevocations, store, hosts: [] })
    } finally {
      store.close()
      trustedRevocations.close()
      evidence.close()
    }
  }

  assert.throws(recover, unavailable)
  for (const records of [
    [{ ...history[0], revision: rollout.revision }, history[1]],
    [history[0], { ...history[1], revokedKeyId: latest.previousKeyId }],
    history,
  ]) {
    rmSync(candidatePath)
    const store = openTrustRevocationStore(candidatePath, organizationId)
    try {
      for (const record of records) store.record(record)
    } finally {
      store.close()
    }
    if (records !== history) assert.throws(recover, unavailable)
  }
  const result = recover()
  assert.deepEqual(recover(), result)
  assert.equal(result.revision, latest.revision)
  assert.deepEqual(result.pendingApprovals, { blocked: true })
  assert.deepEqual(result.enrollment, { blocked: true })
  writeFileSync(registryPath, oldRegistry)
  assert.throws(recover, unavailable)
  assert.deepEqual(readFileSync(registryPath), oldRegistry)
  writeFileSync(registryPath, currentRegistry)
  writeFileSync(candidatePath, partialLedger)
  assert.throws(recover, unavailable)
})
