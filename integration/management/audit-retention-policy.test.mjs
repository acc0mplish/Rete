import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { createAuditLifecycle } from './audit-lifecycle.mjs'
import { createAuditRetentionPolicy } from './audit-retention-policy.mjs'
import { makeAuditRecord } from './registry/device-audit-fixture.mjs'
import { createDeviceAuditStore } from './registry/device-audit-store.mjs'

const day = 86_400_000
const scope = { organization: 'synthetic', id: 'device', generation: 1 }
const denied = { status: 403, code: 'denied' }
const conflict = { status: 409, code: 'audit-conflict' }

function setup(t) {
  const ledger = new DatabaseSync(':memory:')
  const collector = new DatabaseSync(':memory:')
  t.after(() => { collector.close(); ledger.close() })
  return { ledger, collector, ...retentionFixture(ledger, collector) }
}

function retentionFixture(ledger, collector) {
  let time = 0
  let grant = {
    ...scope, actor: 'synthetic-actor', login: 'synthetic-login',
    revision: 'policy-1', permissionRevision: 'grant-1', canSweep: true, days: 2,
  }
  const options = {
    now: () => time,
    journalKey: Buffer.alloc(32, 42),
    resolveAuthority: principal => principal === grant.login ? grant : null,
  }
  const store = createDeviceAuditStore(collector, options)
  const lifecycle = createAuditLifecycle(ledger, collector, options)
  const policy = createAuditRetentionPolicy(ledger, collector, options)

  function submit(target = scope, records = [makeAuditRecord()], first = 1) {
    collector.exec('BEGIN IMMEDIATE')
    try {
      store.collect(target, { id: target.id, generation: target.generation, first, records })
      collector.exec('COMMIT')
    } catch (error) {
      collector.exec('ROLLBACK')
      throw error
    }
  }

  return { options, lifecycle, policy, submit,
    clock: value => { time = value },
    change: values => { grant = { ...grant, ...values } },
  }
}

const login = 'synthetic-login'
const count = collector => collector.prepare('SELECT count(*) AS count FROM device_audit_records').get().count

test('authoritative duration controls the inclusive boundary and sweep replay stays redacted', t => {
  const { ledger, collector, lifecycle, policy, submit, clock } = setup(t)
  const request = { ...scope, days: 1, cutoff: Number.MAX_SAFE_INTEGER }
  const record = makeAuditRecord()
  submit(scope, [record])
  lifecycle.record(scope)
  clock(2 * day - 1)
  const early = policy.review(login, request)
  assert.equal(policy.outcome(login, scope, early), null)
  assert.deepEqual(policy.sweep(login, request, early), { status: 'confirmed', expired: 0 })
  clock(2 * day)
  assert.equal(policy.sweep(login, request, early).expired, 0)
  assert.equal(count(collector), 1)
  const token = policy.review(login, request)
  const expected = { status: 'confirmed', expired: 1 }
  assert.deepEqual(policy.sweep(login, request, token), expected)
  assert.deepEqual(policy.outcome(login, scope, token), expected)
  assert.equal(count(collector), 0)
  submit(scope, [record])
  assert.deepEqual(policy.sweep(login, scope, token), expected)
  assert.equal(count(collector), 0)
  const journal = JSON.stringify(ledger.prepare('SELECT * FROM audit_retention_reviews').all())
  for (const privateValue of [record.peer, record.session, login, 'synthetic-actor', 'policy-1']) {
    assert.equal(journal.includes(privateValue), false)
  }
})

test('current revision, login, grant and exact scope gate consumption', t => {
  const { collector, lifecycle, policy, submit, clock, change } = setup(t)
  submit()
  lifecycle.record(scope)
  clock(3 * day)
  const approved = policy.review(login, scope)
  for (const target of [{ ...scope, organization: 'other' }, { ...scope, id: 'other' }, { ...scope, generation: 2 }]) {
    submit(target)
    lifecycle.record(target)
    assert.throws(() => policy.sweep(login, target, approved), denied)
  }
  assert.throws(() => policy.sweep(login, scope, 'unknown'), denied)
  change({ revision: 'policy-2', days: 1 })
  assert.throws(() => policy.sweep(login, scope, approved), denied)
  change({ revision: 'policy-3', days: 2 })
  assert.throws(() => policy.sweep(login, scope, approved), denied)
  const current = policy.review(login, scope)
  change({ login: 'replacement-login' })
  assert.throws(() => policy.sweep(login, scope, current), denied)
  assert.throws(() => policy.sweep('replacement-login', scope, current), denied)
  const replacement = policy.review('replacement-login', scope)
  change({ canSweep: false })
  assert.throws(() => policy.sweep('replacement-login', scope, replacement), denied)
  assert.throws(() => policy.outcome('replacement-login', scope, replacement), denied)
  assert.equal(count(collector), 4)
})

test('receipt time and persisted outcome tampering fail closed', t => {
  const { ledger, collector, lifecycle, policy, submit, clock } = setup(t)
  submit()
  lifecycle.record(scope)
  clock(3 * day)
  const token = policy.review(login, scope)
  collector.exec('UPDATE device_audit_records SET received_at = 1')
  assert.throws(() => policy.sweep(login, scope, token), conflict)
  assert.equal(count(collector), 1)
  collector.exec('UPDATE device_audit_records SET received_at = 0')
  assert.equal(policy.sweep(login, scope, token).expired, 1)
  assert.throws(() => ledger.exec("UPDATE audit_retention_reviews SET payload = '{}'"))
  ledger.exec("DROP TRIGGER audit_retention_no_update; UPDATE audit_retention_reviews SET payload = '{}' WHERE phase = 'outcome'")
  assert.throws(() => policy.outcome(login, scope, token), conflict)
  assert.throws(() => policy.sweep(login, scope, token), conflict)
})

test('only the expired witnessed prefix is deleted and surviving receipt times remain bound', t => {
  const { collector, lifecycle, policy, submit, clock } = setup(t)
  const first = makeAuditRecord()
  submit(scope, [first])
  clock(day)
  const second = makeAuditRecord(first.hash)
  submit(scope, [second], 2)
  lifecycle.record(scope)
  clock(2 * day)
  const token = policy.review(login, scope)
  assert.deepEqual(policy.sweep(login, scope, token), { status: 'confirmed', expired: 1 })
  assert.equal(count(collector), 1)
  assert.equal(collector.prepare('SELECT sequence FROM device_audit_records').get().sequence, 2)
  assert.equal(lifecycle.verify(scope).expired, 1)
  collector.exec('UPDATE device_audit_records SET received_at = 0')
  assert.throws(() => lifecycle.verify(scope), conflict)
})
