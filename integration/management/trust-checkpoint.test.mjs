import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { createRegistry } from './registry.mjs'
import { admin, pc, read, rollout, unavailable, viewer } from './tests/trust-rollout-fixture.mjs'

function setup(t) {
  const directory = mkdtempSync(join(tmpdir(), 'rete-checkpoint-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  const config = {
    db: join(directory, 'registry.sqlite'), organization: { id: 'org', label: 'Fleet' },
    sites: [{ id: 's1', label: 'Site' }], devices: [pc], members: [admin, viewer],
    trustRollout: rollout,
  }
  createRegistry(config).close()
  return config
}

const evidence = { ...rollout, retiredKeyIds: ['c'.repeat(32)] }

test('checkpoint dependency fails closed for missing, unreadable, and invalid evidence', t => {
  const config = setup(t)
  for (const provider of [
    undefined, null, evidence, () => undefined, () => { throw new Error('read failed') },
    async () => evidence, async () => { throw new Error('read failed') },
    () => ({ ...evidence, retiredKeyIds: undefined }),
    () => ({ ...evidence, retiredKeyIds: Array(1) }),
    () => ({ ...evidence, retiredKeyIds: ['c'.repeat(32), 'c'.repeat(32)] }),
    () => ({ ...evidence, retiredKeyIds: [rollout.targetKeyId] }),
    () => ({ ...evidence, organizationId: 'other' }),
    () => ({ ...evidence, revision: evidence.revision + 1 }),
    () => ({ ...evidence, targetKeyId: 'd'.repeat(32) }),
  ]) {
    assert.throws(() => createRegistry(config, { trustCheckpointProvider: provider }), unavailable)
  }
})

test('checkpoint accepts matching evidence and refuses retired keys in a later rollout', t => {
  const config = setup(t)
  const dependencies = {
    trustCheckpointProvider(organizationId) {
      assert.equal(organizationId, config.organization.id)
      return evidence
    },
  }
  const registry = createRegistry(config, dependencies)
  try {
    assert.equal(read(registry).revision, rollout.revision)
    assert.throws(() => read(registry, '', viewer), { status: 403, code: 'forbidden' })
  } finally {
    registry.close()
  }
  const [retired] = evidence.retiredKeyIds
  for (const field of ['previousKeyId', 'targetKeyId']) {
    const nextRollout = { ...rollout, revision: rollout.revision + 1, [field]: retired }
    assert.throws(() => createRegistry({ ...config, trustRollout: nextRollout }, dependencies), unavailable)
  }
})

test('checkpoint rejects a retired key in the stored state even if config replaces it', t => {
  const config = setup(t)
  const floor = {
    ...evidence, revision: rollout.revision - 1, previousKeyId: 'd'.repeat(32),
    targetKeyId: 'e'.repeat(32), retiredKeyIds: [rollout.previousKeyId],
  }
  const nextRollout = { ...rollout, revision: rollout.revision + 1, previousKeyId: rollout.targetKeyId, targetKeyId: 'f'.repeat(32) }
  assert.throws(() => createRegistry({ ...config, trustRollout: nextRollout }, {
    trustCheckpointProvider: () => floor,
  }), unavailable)
})

test('configured checkpoint rejects missing and malformed persisted trust state', t => {
  const config = setup(t)
  const dependencies = { trustCheckpointProvider: () => evidence }
  assert.throws(() => createRegistry({ ...config, db: join(dirname(config.db), 'fresh.sqlite') }, dependencies), unavailable)
  const db = new DatabaseSync(config.db)
  try {
    db.prepare('UPDATE trust_rollout_state SET target_key_id = ?').run('malformed')
    assert.throws(() => createRegistry(config, dependencies), unavailable)
    db.exec('DELETE FROM trust_rollout_state')
    assert.throws(() => createRegistry(config, dependencies), unavailable)
  } finally {
    db.close()
  }
})

test('unrelated legacy config and checkpoint-shaped config have no checkpoint authority', t => {
  const config = setup(t)
  const registry = createRegistry({
    ...config, trustRollout: undefined, legacyOption: true,
    trustCheckpoint: { ...evidence, revision: 100 },
    trustCheckpointProvider: { enabled: true },
  })
  try {
    assert.equal(read(registry).revision, null)
  } finally {
    registry.close()
  }
})
