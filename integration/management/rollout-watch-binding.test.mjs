import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { createRegistry } from './registry.mjs'
import { createRolloutRetain } from './registry/rollout-retain.mjs'
import { createRolloutResults } from './registry/rollout-results.mjs'

test('a successful watch cannot be moved between operations for the same installation', t => {
  const epoch = Date.parse('2026-05-01T12:00:00.000Z')
  t.mock.timers.enable({ apis: ['Date'], now: epoch })
  const directory = mkdtempSync(join(tmpdir(), 'rete-watch-binding-'))
  const path = join(directory, 'registry.sqlite')
  const admin = { id: 'admin', label: 'Admin', role: 'admin', issuer: 'issuer', subject: 'a', sites: [] }
  const device = { id: 'pc-a', name: 'a', site: 's1', generation: 1, fingerprint: 'a'.repeat(64) }
  const registry = createRegistry({
    db: path, devices: [device], members: [admin], organization: { id: 'org', label: 'Fleet' },
    sites: [{ id: 's1', label: 'Seoul' }],
  })
  const db = new DatabaseSync(path)
  t.after(() => {
    db.close()
    registry.close()
    rmSync(directory, { recursive: true, force: true })
  })
  const retain = createRolloutRetain({ db, organizationId: 'org' })
  const results = createRolloutResults({ db, organizationId: 'org' })
  const access = { configured: admin, admin: true, allowed: new Set(['s1']),
    revision: registry.me(admin).scopeRevision }
  function capture() {
    const { id } = device
    const { operationId } = registry.startWatchBatch(admin, {
      operationId: randomUUID(), targets: [{ id, editVersion: registry.detail(admin, id).device.editVersion }],
    })
    return retain.capture(access, { operationId, siteId: 's1', group: null })
  }
  const a = capture()
  t.mock.timers.setTime(epoch + 900_000)
  const b = capture()
  const [original] = a.targets
  const [other] = b.targets
  assert.ok(original.watchId && other.watchId)
  assert.notEqual(original.watchId, other.watchId)
  assert.equal(original.binding, other.binding)
  t.mock.timers.setTime(epoch + 901_000)
  registry.report(device.fingerprint, {
    id: device.id, generation: 1, sequence: 1, os: 'linux', version: '1.0.0',
  })
  assert.equal(results.collect(access, b.operationId).counts.success, 1)
  const collect = () => results.collect(access, a.operationId)
  const updateHash = db.prepare('UPDATE rollout_snapshot SET request_hash = ? WHERE operation_id = ?')
  const frozen = db.prepare('SELECT request_hash FROM rollout_snapshot WHERE operation_id = ?').get(a.operationId)
  updateHash.run('0'.repeat(64), a.operationId)
  assert.throws(collect, { status: 503, code: 'unavailable' })
  updateHash.run(frozen.request_hash, a.operationId)
  assert.equal(db.prepare('UPDATE rollout_target SET watch_id = ? WHERE operation_id = ?')
    .run(other.watchId, a.operationId).changes, 1)
  const conflict = { status: 409, code: 'stale-rollout' }
  assert.throws(collect, conflict)
  const rewritten = createHash('sha256').update(JSON.stringify([
    'org', a.operationId, a.siteId, a.group, a.cutoffAt,
    [[other.id, other.generation, other.binding, other.watchId, other.exclusion]],
  ])).digest('hex')
  updateHash.run(rewritten, a.operationId)
  assert.throws(collect, conflict)
  assert.throws(() => retain.read(access, a.operationId), conflict)
  assert.equal(db.prepare('SELECT count(*) AS n FROM rollout_receipt WHERE operation_id = ?').get(a.operationId).n, 0)
  assert.equal(db.prepare("SELECT count(*) AS n FROM rollout_result WHERE operation_id = ? AND outcome = 'success'")
    .get(a.operationId).n, 0)
  assert.equal(results.read(access, b.operationId).counts.success, 1)
})
