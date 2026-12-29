import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { createRegistry } from './registry.mjs'
import { makeAuditRecord } from './registry/device-audit-fixture.mjs'
import { createInstallationLifecycle } from './registry/installation-lifecycle.mjs'

const admin = { id: 'admin', label: 'Admin', role: 'admin', issuer: 'issuer', subject: 'admin', sites: [] }
const organization = { id: 'synthetic-org', label: 'Synthetic' }
const pc = { id: 'pc1', site: 'a', name: 'Synthetic PC', generation: 1, fingerprint: 'a'.repeat(64) }
const other = { ...pc, id: 'pc2', fingerprint: 'b'.repeat(64) }
const replacement = { ...pc, generation: 2, fingerprint: 'c'.repeat(64) }
const scope = { organizationId: organization.id, allowedSites: new Set(['a']) }
const target = { assetId: pc.id, deviceId: pc.id, siteId: pc.site, generation: pc.generation }
const forbidden = { status: 403, code: 'forbidden' }
const idle = { state: 'idle' }

function fixture(t) {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-05-01T12:00:00.000Z') })
  const dir = mkdtempSync(join(tmpdir(), 'rete-installation-ingress-restart-'))
  const path = join(dir, 'registry.sqlite')
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return (device, run) => {
    const registry = createRegistry({
      db: path, organization, devices: [device, other], members: [admin],
      sites: [{ id: 'a', label: 'A' }], syntheticDeviceAudits: true,
    })
    try {
      const db = new DatabaseSync(path)
      try {
        return run(registry, db)
      } finally {
        db.close()
      }
    } finally {
      registry.close()
    }
  }
}

function observe(journal, action, kind = 'operator-attestation') {
  const view = journal.read(scope, target)
  return journal.record(scope, target, {
    action, operationId: randomUUID(), enrollmentSequence: view.enrollment.sequence,
    expectedRevision: view.revision, proof: { kind, reference: randomUUID() },
  })
}

const binding = ({ id, generation }) => ({ id, generation })
const ready = (registry, device) =>
  registry.reportReadiness(device.fingerprint, { ...binding(device), localSequence: null })
const report = (registry, device, sequence) =>
  registry.report(device.fingerprint, { ...binding(device), sequence, os: 'linux', version: '1.0.0' })
const audit = (registry, device) =>
  registry.deviceAudit(device.fingerprint, { ...binding(device), first: 1, records: [makeAuditRecord()] })
const watch = registry => registry.reportWatch(admin, pc.id, undefined, true)
const claim = { ...binding(pc), sequence: 2, requestId: randomUUID(), action: 'claim' }

function durableEvidence(db, operationId) {
  const binding = db.prepare('SELECT binding FROM assignment WHERE id = ?').get(pc.id).binding
  return {
    watch: db.prepare('SELECT * FROM report_watch WHERE operation_id = ?').get(operationId),
    attempts: db.prepare('SELECT * FROM report_lease WHERE operation_id = ? ORDER BY attempt').all(operationId),
    receipt: db.prepare('SELECT * FROM first_receipt WHERE binding = ?').get(binding),
    reports: db.prepare('SELECT * FROM report_history WHERE binding = ? ORDER BY sequence').all(binding),
  }
}

function assertDenied(registry, device, ...leaseRequests) {
  assert.throws(() => ready(registry, device), forbidden)
  assert.throws(() => report(registry, device, 2), forbidden)
  assert.throws(() => audit(registry, device), forbidden)
  for (const body of leaseRequests) assert.throws(() => registry.reportLease(device.fingerprint, body), forbidden)
}

test('pause survives restart and a new enrollment cannot reuse the old watch or lease', t => {
  const open = fixture(t)
  const saved = open(pc, (registry, db) => {
    assert.deepEqual(report(registry, pc, 1), { accepted: true })
    assert.equal(audit(registry, pc).accepted, 1)
    const operationId = randomUUID()
    registry.reportWatch(admin, pc.id, { operationId, revision: watch(registry).revision, action: 'start' })
    const lease = registry.reportLease(pc.fingerprint, claim)
    assert.equal(lease.state, 'leased')
    const start = { ...claim, action: 'start', operationId, attempt: lease.attempt }
    const journal = createInstallationLifecycle(db, organization.id)
    const event = observe(journal, 'pause')
    const { revision, ...view } = watch(registry)
    const evidence = durableEvidence(db, operationId)
    assert.equal(evidence.watch.operation_id, operationId)
    assert.equal(evidence.attempts.length, 1)
    assert.equal(evidence.receipt.sequence, 1)
    assert.equal(evidence.reports.length, 1)
    return { event, start, revision, view, evidence }
  })
  open(pc, (registry, db) => {
    assertDenied(registry, pc, claim, saved.start)
    const { revision, ...view } = watch(registry)
    assert.notEqual(revision, saved.revision)
    assert.deepEqual(view, saved.view)
    assert.deepEqual(durableEvidence(db, saved.start.operationId), saved.evidence)
    const journal = createInstallationLifecycle(db, organization.id)
    assert.deepEqual(journal.read(scope, target).events, [saved.event])
    assert.deepEqual(report(registry, other, 1), { accepted: true })
  })
  open(replacement, (registry, db) => {
    assertDenied(registry, pc, claim, saved.start)
    assert.equal(ready(registry, replacement).state, 'initial')
    assert.equal(ready(registry, other).hasReport, true)
    assert.equal(watch(registry).watch, null)
    assert.deepEqual(watch(registry).attempts, [])
    for (const body of [claim, saved.start]) {
      assert.deepEqual(registry.reportLease(replacement.fingerprint, { ...body, ...binding(replacement) }), idle)
    }
    const journal = createInstallationLifecycle(db, organization.id)
    const fresh = journal.read(scope, { ...target, generation: replacement.generation })
    assert.equal(fresh.enrollment.status, 're-enrolled')
    assert.equal(fresh.state, 'installed')
    assert.equal(fresh.revision, 0)
    assert.deepEqual(report(registry, replacement, 1), { accepted: true })
    assert.equal(audit(registry, replacement).accepted, 1)
    const retained = db.prepare('SELECT state FROM installation_lifecycle_event WHERE id = ? AND generation = ?')
    assert.equal(retained.get(pc.id, pc.generation).state, 'paused')
    assert.equal(db.prepare('SELECT count(*) AS count FROM report_lease WHERE operation_id = ?')
      .get(saved.start.operationId).count, 1)
  })
})

test('physical confirmation restores the same installation across another restart', t => {
  const open = fixture(t)
  open(pc, (_registry, db) => {
    const journal = createInstallationLifecycle(db, organization.id)
    observe(journal, 'pause')
    observe(journal, 'request-physical-check')
  })
  open(pc, (registry, db) => {
    assertDenied(registry, pc, claim)
    observe(createInstallationLifecycle(db, organization.id), 'confirm-present', 'physical-presence')
  })
  open(pc, registry => {
    assert.equal(ready(registry, pc).state, 'initial')
    assert.equal(audit(registry, pc).accepted, 1)
    assert.deepEqual(report(registry, pc, 1), { accepted: true })
    assert.deepEqual(registry.reportLease(pc.fingerprint, claim), idle)
  })
})

for (const damage of [
  "UPDATE installation_lifecycle_event SET proof_kind = 'physical-presence' WHERE revision = 1",
  'UPDATE installation_lifecycle_event SET enrollment_sequence = enrollment_sequence + 100 WHERE revision = 1',
  "UPDATE installation_lifecycle_event SET id = 'wrong', generation = 5, organization_id = 'wrong'",
  'DELETE FROM installation_lifecycle_event WHERE revision = 2',
]) {
  test(`restart fails closed despite final installed state after ${damage}`, t => {
    const open = fixture(t)
    open(pc, (registry, db) => {
      const journal = createInstallationLifecycle(db, organization.id)
      observe(journal, 'pause')
      observe(journal, 'request-physical-check')
      observe(journal, 'confirm-present', 'physical-presence')
      assert.deepEqual(report(registry, pc, 1), { accepted: true })
      db.exec(`
        DROP TRIGGER installation_lifecycle_no_update;
        DROP TRIGGER installation_lifecycle_no_delete;
        PRAGMA ignore_check_constraints = ON;
        ${damage};
      `)
    })
    open(pc, registry => {
      assertDenied(registry, pc, claim)
      assert.deepEqual(report(registry, other, 1), { accepted: true })
    })
  })
}

test('an unreadable journal or migration remnant fails closed after restart', t => {
  const open = fixture(t)
  open(pc, (_registry, db) => {
    const journal = createInstallationLifecycle(db, organization.id)
    observe(journal, 'unmanage')
    db.exec('ALTER TABLE installation_lifecycle_event RENAME TO installation_lifecycle_legacy')
  })
  open(pc, (registry, db) => {
    assertDenied(registry, pc, claim)
    db.exec(`
      ALTER TABLE installation_lifecycle_legacy RENAME TO installation_lifecycle_event;
      ALTER TABLE installation_lifecycle_event RENAME COLUMN proof_kind TO damaged_proof;
    `)
  })
  open(pc, registry => assertDenied(registry, pc, claim))
})
