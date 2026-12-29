import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { createAuditLifecycle } from './audit-lifecycle.mjs'
import { makeAuditRecord } from './registry/device-audit-fixture.mjs'
import { createDeviceAuditStore } from './registry/device-audit-store.mjs'

const scope = { organization: 'synthetic', id: 'device', generation: 1 }
const conflict = { status: 409, code: 'audit-conflict' }
const unavailable = { status: 503, code: 'unavailable' }
const day = 86_400_000

test('verifier requires a witnessed tip and rejects unresolved expiry after reopen', t => {
  const directory = mkdtempSync(join(tmpdir(), 'rete-audit-witness-'))
  const collector = new DatabaseSync(join(directory, 'collector.sqlite'))
  const filename = join(directory, 'ledger.sqlite')
  let ledger = new DatabaseSync(filename)
  t.after(() => {
    ledger.close()
    collector.close()
    rmSync(directory, { recursive: true, force: true })
  })
  let time = 0
  const clock = { now: () => time }
  const store = createDeviceAuditStore(collector, clock)
  let lifecycle = createAuditLifecycle(ledger, collector, clock)
  assert.throws(() => lifecycle.verify(scope), conflict)
  const initial = lifecycle.record(scope)
  assert.equal(lifecycle.verify(scope).expired, 0)
  collector.exec('BEGIN IMMEDIATE')
  store.collect(scope, { id: scope.id, generation: scope.generation, first: 1, records: [makeAuditRecord()] })
  collector.exec('COMMIT')
  assert.throws(() => lifecycle.verify(scope), conflict)
  const tip = lifecycle.record(scope)
  assert.deepEqual(lifecycle.verify(scope), { checkpoint: tip, anchor: initial, expired: 0 })

  time = day
  ledger.exec(`CREATE TRIGGER reject_confirmation BEFORE INSERT ON device_audit_expiry_evidence
    WHEN NEW.confirmed = 1 BEGIN SELECT RAISE(IGNORE); END;`)
  assert.throws(() => lifecycle.expire(scope, { days: 1 }), unavailable)
  ledger.close()
  ledger = new DatabaseSync(filename)
  lifecycle = createAuditLifecycle(ledger, collector, clock)
  assert.throws(() => lifecycle.verify(scope), unavailable)
  assert.throws(() => lifecycle.expire(scope, { days: 1 }), unavailable)
  for (const other of [{ ...scope, organization: 'other' }, { ...scope, generation: 2 }]) {
    assert.throws(() => lifecycle.verify(other), conflict)
    lifecycle.record(other)
    assert.equal(lifecycle.verify(other).expired, 0)
  }
})

test('verifier rejects a collector anchor without independent confirmation', t => {
  const collector = new DatabaseSync(':memory:')
  const ledger = new DatabaseSync(':memory:')
  t.after(() => {
    ledger.close()
    collector.close()
  })
  let time = 0
  const clock = { now: () => time }
  const store = createDeviceAuditStore(collector, clock)
  const lifecycle = createAuditLifecycle(ledger, collector, clock)
  collector.exec('BEGIN IMMEDIATE')
  store.collect(scope, { id: scope.id, generation: scope.generation, first: 1, records: [makeAuditRecord()] })
  collector.exec('COMMIT')
  const checkpoint = lifecycle.record(scope)
  time = day
  assert.equal(store.expire(scope, { checkpoint, days: 1 }).expired, 1)
  assert.throws(() => lifecycle.verify(scope), conflict)
})
