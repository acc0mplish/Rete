import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { createAuditLifecycle } from './audit-lifecycle.mjs'
import { createAuditRetentionPolicy } from './audit-retention-policy.mjs'
import { makeAuditRecord } from './registry/device-audit-fixture.mjs'
import { createDeviceAuditStore } from './registry/device-audit-store.mjs'

const scope = { organization: 'synthetic', id: 'device', generation: 1 }
const unavailable = { status: 503, code: 'unavailable' }
const conflict = { status: 409, code: 'audit-conflict' }
const login = 'synthetic-login'
const day = 86_400_000

function fixture(t, sweepTime = day) {
  const directory = mkdtempSync(join(tmpdir(), 'rete-retention-'))
  let ledger, collector
  let time = 0
  let canSweep = true
  const options = {
    now: () => time, journalKey: Buffer.alloc(32, 13),
    resolveAuthority: principal => principal === login ? {
      ...scope, actor: 'synthetic-actor', login, canSweep, revision: 'policy-1',
      permissionRevision: 'grant-1', days: 1,
    } : null,
  }
  function open() {
    ledger = new DatabaseSync(join(directory, 'ledger.sqlite'))
    collector = new DatabaseSync(join(directory, 'collector.sqlite'))
  }
  function close() {
    collector.close()
    ledger.close()
  }
  open()
  t.after(() => {
    close()
    rmSync(directory, { recursive: true, force: true })
  })
  const store = createDeviceAuditStore(collector, options)
  const record = makeAuditRecord()
  collector.exec('BEGIN IMMEDIATE')
  store.collect(scope, { id: scope.id, generation: scope.generation, first: 1, records: [record] })
  collector.exec('COMMIT')
  time = sweepTime
  createAuditLifecycle(ledger, collector, options).record(scope)
  return {
    get ledger() { return ledger },
    get collector() { return collector },
    policy: (db = collector) => createAuditRetentionPolicy(ledger, db, options),
    restart() { close(); open() },
    revoke() { canSweep = false },
    restore() { canSweep = true },
    append() {
      const next = makeAuditRecord(record.hash)
      collector.exec('BEGIN IMMEDIATE')
      store.collect(scope, { id: scope.id, generation: scope.generation, first: 2, records: [next] })
      collector.exec('COMMIT')
      createAuditLifecycle(ledger, collector, options).record(scope)
      time = day
    },
    count: () => collector.prepare('SELECT count(*) AS count FROM device_audit_records').get().count,
    evidence: () => ledger.prepare('SELECT confirmed FROM device_audit_expiry_evidence ORDER BY confirmed')
      .all().map(row => row.confirmed),
  }
}

test('reopen confirms a committed collector deletion exactly once', t => {
  const f = fixture(t)
  let policy = f.policy()
  const token = policy.review(login, scope)
  f.ledger.exec(`CREATE TRIGGER reject_confirmation BEFORE INSERT ON device_audit_expiry_evidence
    WHEN NEW.confirmed = 1 BEGIN SELECT RAISE(IGNORE); END;`)
  assert.throws(() => policy.sweep(login, scope, token), unavailable)
  assert.equal(f.count(), 0)
  assert.deepEqual(f.evidence(), [0])
  f.restart()
  f.ledger.exec('DROP TRIGGER reject_confirmation')
  policy = f.policy()
  assert.equal(policy.outcome(login, scope, token), null)
  assert.deepEqual(policy.sweep(login, scope, token), { status: 'confirmed', expired: 1 })
  assert.deepEqual(policy.sweep(login, scope, token), { status: 'confirmed', expired: 1 })
  assert.deepEqual(f.evidence(), [0, 1])
  f.revoke()
  assert.throws(() => policy.outcome(login, scope, token), { status: 403, code: 'denied' })
})

function failingCommit(db) {
  return new Proxy(db, {
    get(target, name) {
      if (name === 'exec') return sql => {
        if (sql === 'COMMIT') throw new Error('synthetic collector commit interruption')
        return target.exec(sql)
      }
      const value = Reflect.get(target, name)
      return typeof value === 'function' ? value.bind(target) : value
    },
  })
}

for (const revoked of [false, true]) {
  test(`reopen after rolled-back collector commit with revoked=${revoked}`, t => {
    const f = fixture(t)
    let policy = f.policy(failingCommit(f.collector))
    const token = policy.review(login, scope)
    assert.throws(() => policy.sweep(login, scope, token), unavailable)
    assert.deepEqual(f.evidence(), [0])
    assert.equal(f.count(), 1)
    f.restart()
    policy = f.policy()
    assert.equal(policy.outcome(login, scope, token), null)
    if (revoked) {
      f.revoke()
      assert.throws(() => policy.sweep(login, scope, token), { status: 403, code: 'denied' })
      assert.equal(f.count(), 1)
      assert.deepEqual(f.evidence(), [0])
    } else {
      assert.deepEqual(policy.sweep(login, scope, token), { status: 'confirmed', expired: 1 })
      assert.equal(f.count(), 0)
      assert.deepEqual(f.evidence(), [0, 1])
    }
  })
}

test('reopen refuses to confirm a tampered collector anchor or intent', t => {
  const f = fixture(t)
  let policy = f.policy()
  const token = policy.review(login, scope)
  f.ledger.exec(`CREATE TRIGGER reject_confirmation BEFORE INSERT ON device_audit_expiry_evidence
    WHEN NEW.confirmed = 1 BEGIN SELECT RAISE(IGNORE); END;`)
  assert.throws(() => policy.sweep(login, scope, token), unavailable)
  f.restart()
  f.ledger.exec('DROP TRIGGER reject_confirmation')
  policy = f.policy()
  f.collector.exec("UPDATE device_audit_anchors SET head = printf('%064d', 0)")
  assert.throws(() => policy.sweep(login, scope, token), conflict)
  f.ledger.exec("DROP TRIGGER audit_retention_no_update; UPDATE audit_retention_reviews SET payload = '{}' WHERE phase = 'intent'")
  assert.throws(() => policy.sweep(login, scope, token), conflict)
  assert.deepEqual(f.evidence(), [0])
})

test('zero-row intent confirms its original prefix after checkpoint advance and restart', t => {
  const f = fixture(t, 1)
  let policy = f.policy()
  const token = policy.review(login, scope)
  f.ledger.exec(`CREATE TRIGGER reject_outcome BEFORE INSERT ON audit_retention_reviews
    WHEN NEW.phase = 'outcome' BEGIN SELECT RAISE(IGNORE); END;`)
  assert.throws(() => policy.sweep(login, scope, token), unavailable)
  assert.equal(policy.outcome(login, scope, token), null)
  f.append()
  f.restart()
  f.ledger.exec('DROP TRIGGER reject_outcome')
  policy = f.policy()
  f.revoke()
  assert.throws(() => policy.sweep(login, scope, token), { status: 403, code: 'denied' })
  f.restore()
  const result = { status: 'confirmed', expired: 0 }
  assert.deepEqual(policy.sweep(login, scope, token), result)
  assert.equal(f.count(), 2)
  f.restart()
  policy = f.policy()
  assert.deepEqual(policy.outcome(login, scope, token), result)
  assert.deepEqual(policy.sweep(login, scope, policy.review(login, scope)), { status: 'confirmed', expired: 1 })
  assert.equal(f.count(), 1)
})
