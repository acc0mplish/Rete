import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { copyFileSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createRegistry } from './registry.mjs'
import { admin, device, observation, pc, read, report, rollout } from './tests/trust-rollout-fixture.mjs'

const registryUrl = new URL('./registry.mjs', import.meta.url).href
const restartSource = `
  import { createRegistry } from ${JSON.stringify(registryUrl)}
  const [config, checkpoint] = JSON.parse(process.argv[1])
  try {
    const registry = createRegistry(config, { trustCheckpointProvider: () => checkpoint })
    registry.close()
    console.log('started')
  } catch (error) {
    if (error.status !== 503 || error.code !== 'unavailable') throw error
    console.log('unavailable')
  }
`

function restart(config, checkpoint, expected) {
  const child = spawnSync(process.execPath, [
    '--input-type=module', '--eval', restartSource, JSON.stringify([config, checkpoint]),
  ], { encoding: 'utf8', timeout: 15_000 })
  assert.ifError(child.error)
  assert.equal(child.status, 0, child.stderr)
  assert.equal(child.stdout.trim(), expected)
}

test('fresh processes reject restored and cross-organization DBs before startup changes', t => {
  const directory = mkdtempSync(join(tmpdir(), 'rete-checkpoint-recovery-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  const config = {
    db: join(directory, 'registry.sqlite'), organization: { id: 'org', label: 'Fleet' },
    sites: [{ id: 's1', label: 'Site' }], devices: [pc], members: [admin], trustRollout: rollout,
  }
  const registry = createRegistry(config)
  try {
    assert.deepEqual(report(registry, pc, 1, observation()), { accepted: true })
    assert.equal(read(registry).counts.target, 1)
  } finally {
    registry.close()
  }
  const backup = join(directory, 'old.sqlite')
  copyFileSync(config.db, backup)
  const advanced = {
    ...rollout, revision: rollout.revision + 1,
    previousKeyId: rollout.targetKeyId, targetKeyId: 'd'.repeat(32),
  }
  const checkpoint = { ...advanced, retiredKeyIds: [rollout.previousKeyId] }
  const current = { ...config, trustRollout: advanced }
  createRegistry(current).close()
  restart(current, checkpoint, 'started')
  restart(current, checkpoint, 'started')

  const otherOrganization = { id: 'other', label: 'Other' }
  const foreign = { ...current, organization: otherOrganization, trustRollout: { ...advanced, organizationId: 'other' } }
  const currentBytes = readFileSync(config.db)
  restart(foreign, { ...checkpoint, organizationId: 'other' }, 'unavailable')
  assert.deepEqual(readFileSync(config.db), currentBytes)

  copyFileSync(backup, config.db)
  const restoredBytes = readFileSync(config.db)
  const replacement = { ...current, devices: [device(pc.id, 2, pc.site, 2)] }
  restart(replacement, { ...checkpoint, retiredKeyIds: [] }, 'unavailable')
  restart(replacement, checkpoint, 'unavailable')
  assert.deepEqual(readFileSync(config.db), restoredBytes)
})
