import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { Worker } from 'node:worker_threads'
import { createRegistry } from './registry.mjs'
import { makeAuditRecord } from './registry/device-audit-fixture.mjs'
import { createInstallationLifecycle } from './registry/installation-lifecycle.mjs'

const admin = { id: 'admin', label: 'Admin', role: 'admin', issuer: 'issuer', subject: 'admin', sites: [] }
const organization = { id: 'synthetic-org', label: 'Synthetic' }
const pc = { id: 'pc1', site: 'a', name: 'Synthetic PC', generation: 1, fingerprint: 'a'.repeat(64) }
const other = { ...pc, id: 'pc2', fingerprint: 'b'.repeat(64) }
const scope = { organizationId: organization.id, allowedSites: new Set(['a']) }
const target = { assetId: pc.id, deviceId: pc.id, siteId: pc.site, generation: pc.generation }
const forbidden = { status: 403, code: 'forbidden' }

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'rete-installation-ingress-'))
  const config = {
    db: join(dir, 'registry.sqlite'), organization, devices: [pc, other], members: [admin],
    sites: [{ id: 'a', label: 'A' }], syntheticDeviceAudits: true,
  }
  const registry = createRegistry(config)
  const db = new DatabaseSync(config.db)
  const workers = []
  t.after(async () => {
    await Promise.all(workers.map(worker => worker.terminate()))
    db.close()
    registry.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const initializeJournal = () => {
    const journal = createInstallationLifecycle(db, organization.id)
    return (action, kind = 'operator-attestation') => {
      const view = journal.read(scope, target)
      return journal.record(scope, target, {
        action, operationId: randomUUID(), enrollmentSequence: view.enrollment.sequence,
        expectedRevision: view.revision, proof: { kind, reference: randomUUID() },
      })
    }
  }
  return { config, registry, db, initializeJournal, workers }
}

const binding = ({ id, generation }) => ({ id, generation })
const claim = (device = pc, sequence = 1) =>
  ({ ...binding(device), sequence, action: 'claim', requestId: randomUUID() })
const ready = (registry, device = pc) =>
  registry.reportReadiness(device.fingerprint, { ...binding(device), localSequence: null })
const report = (registry, sequence, device = pc) =>
  registry.report(device.fingerprint, { ...binding(device), sequence, os: 'linux', version: '1.0.0' })
const audit = (registry, first, record, device = pc) =>
  registry.deviceAudit(device.fingerprint, { ...binding(device), first, records: [record] })

function startWatch(registry) {
  const { revision } = registry.reportWatch(admin, pc.id)
  return registry.reportWatch(admin, pc.id, { action: 'start', operationId: randomUUID(), revision }).watch
}

function assertDenied(registry, request, first, record) {
  assert.throws(() => ready(registry), forbidden)
  assert.throws(() => report(registry, request.sequence), forbidden)
  assert.throws(() => registry.reportLease(pc.fingerprint, request), forbidden)
  assert.throws(() => audit(registry, first, record), forbidden)
}

test('an open registry observes lifecycle changes across connections on every ingress', t => {
  const { registry, db, initializeJournal } = fixture(t)
  const first = makeAuditRecord()
  const second = makeAuditRecord(first.hash)
  assert.equal(ready(registry).state, 'initial')
  assert.deepEqual(registry.reportLease(pc.fingerprint, claim()), { state: 'idle' })
  assert.deepEqual(report(registry, 1), { accepted: true })
  assert.equal(audit(registry, 1, first).accepted, 1)
  const watch = startWatch(registry)
  const request = claim(pc, 2)

  const record = initializeJournal()
  assert.equal(ready(registry).hasReport, true)
  assert.equal(record('pause').state, 'paused')
  assertDenied(registry, request, 2, second)
  assert.equal(record('mark-lost').state, 'lost')
  assertDenied(registry, request, 2, second)
  assert.equal(record('request-physical-check').state, 'awaiting-physical-check')
  assertDenied(registry, request, 2, second)
  assert.equal(registry.reportWatch(admin, pc.id).watch.operationId, watch.operationId)
  assert.equal(registry.detail(admin, pc.id).device.id, pc.id)
  assert.equal(db.prepare('SELECT count(*) AS count FROM report_lease').get().count, 0)
  assert.deepEqual(report(registry, 1, other), { accepted: true })
  assert.equal(ready(registry, other).hasReport, true)
  assert.equal(audit(registry, 1, first, other).accepted, 1)
  assert.deepEqual(registry.reportLease(other.fingerprint, claim(other, 2)), { state: 'idle' })

  assert.equal(record('confirm-present', 'physical-presence').state, 'installed')
  assert.equal(ready(registry).hasReport, true)
  assert.equal(audit(registry, 1, first).duplicate, 1)
  assert.equal(audit(registry, 2, second).accepted, 1)
  assert.equal(registry.reportLease(pc.fingerprint, request).operationId, watch.operationId)
  assert.deepEqual(report(registry, 2), { accepted: true })
})

for (const [name, actions] of [
  ['disposed', [['pause'], ['request-physical-check'], ['record-disposal', 'disposal-attestation']]],
  ['unmanaged', [['unmanage']]],
  ['removed', [['unmanage'], ['record-removal', 'removal-attestation']]],
  ['retired', [['unmanage'], ['retire']]],
]) {
  test(`a verified ${name} state denies all ingress`, t => {
    const { registry, initializeJournal } = fixture(t)
    const record = initializeJournal()
    let event
    for (const action of actions) event = record(...action)
    assert.equal(event.state, name)
    assertDenied(registry, claim(), 1, makeAuditRecord())
  })
}

const claimWorker = `
  const { parentPort, workerData } = require('node:worker_threads')
  const { setTimeout: delay } = require('node:timers/promises')
  async function run() {
    const { createRegistry } = await import(workerData.module)
    const registry = createRegistry(workerData.config)
    try {
      const begin = new Promise(resolve => parentPort.once('message', resolve))
      parentPort.postMessage('ready')
      await begin
      for (let attempt = 0; ; attempt++) {
        try {
          const result = registry.reportLease(workerData.fingerprint, workerData.request)
          parentPort.postMessage(result)
          return
        } catch (error) {
          if (attempt === 50 || error.code !== 'ERR_SQLITE_ERROR' || (error.errcode & 255) !== 5) throw error
          await delay(10)
        }
      }
    } finally {
      registry.close()
    }
  }
  run().catch(error => { throw error })
`

test('competing claims produce one lease, then a committed pause denies claim replay and start', { timeout: 15_000 }, async t => {
  const { config, registry, db, initializeJournal, workers } = fixture(t)
  const record = initializeJournal()
  record('pause')
  record('request-physical-check')
  record('confirm-present', 'physical-presence')
  const watch = startWatch(registry)
  const requests = [claim(), claim()]
  for (const request of requests) {
    const worker = new Worker(claimWorker, {
      eval: true,
      workerData: { config, request, fingerprint: pc.fingerprint, module: new URL('./registry.mjs', import.meta.url).href },
    })
    workers.push(worker)
    assert.deepEqual(await once(worker, 'message'), ['ready'])
  }

  const gate = workers.map(worker => once(worker, 'message'))
  for (const worker of workers) worker.postMessage('claim')
  const results = (await Promise.all(gate)).map(([result]) => result)
  assert.deepEqual(results.map(result => result.state).sort(), ['idle', 'leased'])
  const winner = results.findIndex(result => result.state === 'leased')
  const { operationId, attempt } = results[winner]
  assert.equal(operationId, watch.operationId)
  const leases = () => db.prepare('SELECT * FROM report_lease').all()
  const before = leases()
  assert.equal(before.length, 1)
  record('pause')
  for (const request of [...requests, { ...requests[winner], action: 'start', operationId, attempt }]) {
    assert.throws(() => registry.reportLease(pc.fingerprint, request), forbidden)
  }
  assert.deepEqual(leases(), before)
})
