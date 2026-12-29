import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { createPatchOperation } from './registry/patch-operation.mjs'

const admin = 'fixture-admin'
const query = {
  organizationId: 'fixture-org', scopeRevision: 'fixture-scope', approvalRevision: 'fixture-policy',
  deviceId: 'fixture-device', productId: 'fixture-product', generation: 1,
}
const input = { ...query, targetVersion: '2' }

function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), 'rete-fixture-retry-'))
  const path = join(dir, 'patch.sqlite')
  let db, time = 100, version = '1'
  const record = {
    ...query, siteId: 'fixture-site', allowed: true, activity: 'unknown', reportSequence: 10,
    allowedProducts: new Set([query.productId]),
    baseline: { productId: query.productId, approvalRevision: query.approvalRevision, approved: true, versions: ['2'] },
    snapshot: {
      deviceId: query.deviceId, generation: 1, observedAt: 99,
      software: [{ productId: query.productId, version }],
      os: 'linux', arch: 'x64', memoryBand: '4-to-8-gib',
    },
  }
  function publish(sequence, reportedVersion = version) {
    record.reportSequence = sequence
    record.snapshot.observedAt = ++time
    record.snapshot.software[0].version = reportedVersion
  }
  function open(applyFixture) {
    db?.close()
    db = new DatabaseSync(path)
    return createPatchOperation({
      db, now: () => time, maxAgeMs: 20,
      scope: actor => ({
        admin: actor === admin, organizationId: query.organizationId, revision: query.scopeRevision,
        allowed: new Set(['fixture-site']),
      }),
      lookupScoped: () => record,
      applyFixture, readFixture: () => version,
    })
  }
  function apply(target) {
    version = target.targetVersion
    publish(record.reportSequence + 1)
    return true
  }
  t.after(() => {
    db?.close()
    rmSync(dir, { recursive: true, force: true })
  })
  return { open, publish, apply, record, database: () => db }
}
test('failure persists across restart and retry consumes fresh evidence with an independent ID', t => {
  const { open, publish, apply, record } = setup(t)
  const first = open(() => false).start(admin, input)
  assert.equal(first.status, 'failed')
  assert.equal(first.reason, 'fixture-apply-failed')
  const operation = open(apply)
  const read = { ...query, attemptId: first.attemptId }
  assert.deepEqual(operation.read(admin, read), first)
  const retry = { ...input, retryOf: first.attemptId }
  assert.throws(() => operation.retry(admin, retry), { code: 'attempt-report-not-newer' })
  assert.throws(() => operation.start(admin, input), { code: 'retry-required' })
  publish(9)
  assert.throws(() => operation.retry(admin, retry), { code: 'attempt-report-not-newer' })
  publish(11)
  record.baseline.approved = false
  assert.throws(() => operation.retry(admin, retry), { code: 'baseline-unapproved' })
  record.baseline.approved = true
  const second = operation.retry(admin, retry)
  assert.equal(second.status, 'compliant')
  assert.ok(second.attemptId > first.attemptId)
  assert.equal(second.retryOf, first.attemptId)
  assert.deepEqual(operation.read(admin, read), first)
  assert.throws(() => operation.retry(admin, retry), { code: 'retry-not-current' })
})
test('an uncertain apply persists, blocks overlapping work, and can be retried with a fresh report', t => {
  const { open, publish, apply } = setup(t)
  let blocked = false
  let pending
  const operation = open(target => {
    pending = operation.read(admin, { ...query, attemptId: target.attemptId })
    try {
      operation.start(admin, input)
    } catch (error) {
      blocked = error.code === 'attempt-in-progress'
    }
    throw new Error('fixture callback interrupted')
  })
  const first = operation.start(admin, input)
  assert.equal(blocked, true)
  assert.equal(pending.status, 'unknown')
  assert.equal(pending.inProgress, true)
  assert.equal(pending.reboot, 'deferred')
  assert.equal(first.status, 'unknown')
  assert.equal(first.inProgress, false)
  const restarted = open(apply)
  assert.deepEqual(restarted.read(admin, { ...query, attemptId: first.attemptId }), first)
  publish(11)
  const retry = restarted.retry(admin, { ...input, retryOf: first.attemptId })
  assert.equal(retry.status, 'compliant')
  assert.ok(retry.attemptId > first.attemptId)
})
test('approval restoration cannot reuse evidence consumed during apply across restarts', t => {
  const { open, publish, apply, record } = setup(t)
  let calls = 0
  function revoke(target) {
    calls++
    apply(target)
    record.baseline.approved = false
    return true
  }
  let attempt = open(revoke).start(admin, input)
  for (const sequence of [11, 13]) {
    assert.equal(attempt.status, 'unknown')
    assert.equal(attempt.reportSequence, sequence)
    assert.equal(attempt.reportVersion, null)
    record.baseline.approved = true
    const operation = open(sequence === 11 ? revoke : apply)
    const retry = { ...input, retryOf: attempt.attemptId }
    assert.throws(() => operation.retry(admin, retry), { code: 'attempt-report-not-newer' })
    assert.deepEqual(operation.read(admin, { ...query, attemptId: attempt.attemptId }), attempt)
    assert.equal(calls, sequence === 11 ? 1 : 2)
    publish(sequence + 1)
    attempt = operation.retry(admin, retry)
  }
  assert.equal(attempt.status, 'compliant')
})
for (const approvalRevision of [query.approvalRevision, 'fixture-changed']) {
  test(`revision change spends report 11 before retry under ${approvalRevision}`, t => {
    const { open, publish, apply, record, database } = setup(t)
    const first = open(target => {
      apply(target)
      record.approvalRevision = 'fixture-changed'
      return true
    })
    assert.throws(() => first.start(admin, input), { code: 'approval-changed' })
    record.approvalRevision = record.baseline.approvalRevision = approvalRevision
    const retry = { ...input, approvalRevision, retryOf: 1 }
    assert.throws(() => open(apply).retry(admin, retry), { code: 'attempt-report-not-newer' })
    const saved = open(apply).read(admin, { ...query, approvalRevision, attemptId: 1 })
    assert.deepEqual([saved.reportSequence, saved.reportObservedAt], [11, 101])
    const watermark = database().prepare('SELECT sequence, observed_at FROM fixture_patch_report').get()
    assert.deepEqual([watermark.sequence, watermark.observed_at], [11, 101])
    record.reportSequence = 12
    assert.throws(() => open(apply).retry(admin, retry), { code: 'attempt-report-not-newer' })
    publish(11)
    assert.throws(() => open(apply).retry(admin, retry), { code: 'attempt-report-not-newer' })
    publish(12)
    assert.equal(open(apply).retry(admin, retry).status, 'compliant')
  })
}
test('a higher sequence with a replayed timestamp is still spent', t => {
  const { open, apply, publish, record } = setup(t)
  const first = open(() => {
    record.reportSequence = 11
    return true
  }).start(admin, input)
  assert.equal(first.status, 'unknown')
  assert.equal(first.reportSequence, 11)
  const operation = open(apply)
  const retry = { ...input, retryOf: first.attemptId }
  publish(11)
  assert.throws(() => operation.retry(admin, retry), { code: 'attempt-report-not-newer' })
  publish(12)
  assert.equal(operation.retry(admin, retry).status, 'compliant')
})
test('failed terminal commit leaves durable unknown state and prevents automatic reapply', t => {
  const { open, apply, database } = setup(t)
  const operation = open(apply)
  database().exec(`
    CREATE TRIGGER fixture_fail_patch_finish BEFORE UPDATE ON fixture_patch_attempt
    BEGIN SELECT RAISE(ABORT, 'fixture terminal write failed'); END;
  `)
  assert.throws(() => operation.start(admin, input), /fixture terminal write failed/)
  const restarted = open(() => assert.fail('interrupted fixture must not reapply'))
  const attempt = restarted.read(admin, { ...query, attemptId: 1 })
  assert.equal(attempt.status, 'unknown')
  assert.equal(attempt.inProgress, true)
  assert.equal(attempt.reportVersion, null)
  assert.throws(() => restarted.retry(admin, { ...input, retryOf: 1 }), { code: 'attempt-in-progress' })
})
test('withdrawal during apply preserves a retryable unknown after reauthorization', t => {
  const { open, publish, apply, record } = setup(t)
  const operation = open(target => {
    apply(target)
    record.allowedProducts.clear()
    return true
  })
  assert.throws(() => operation.start(admin, input), { status: 404, code: 'not-found' })
  record.allowedProducts.add(query.productId)
  const restarted = open(apply)
  const attempt = restarted.read(admin, { ...query, attemptId: 1 })
  assert.equal(attempt.status, 'unknown')
  assert.equal(attempt.inProgress, false)
  publish(12)
  const retry = restarted.retry(admin, { ...input, retryOf: attempt.attemptId })
  assert.equal(retry.status, 'compliant')
  assert.equal(retry.retryOf, attempt.attemptId)
})

test('a newer observation with a stale sequence raises just the time floor across reopen', t => {
  const { open, apply, publish, record } = setup(t)
  const first = open(() => { publish(9); return true }).start(admin, input)
  assert.deepEqual([first.reportSequence, first.reportObservedAt], [10, 101])
  const retry = { ...input, retryOf: first.attemptId }
  record.reportSequence = 11
  assert.throws(() => open(apply).retry(admin, retry), { code: 'attempt-report-not-newer' })
  publish(11)
  assert.equal(open(apply).retry(admin, retry).status, 'compliant')
})

for (const patch of [{ deviceId: 'fixture-other' }, { generation: 2 }, { extra: 1 }, { observedAt: 999 }]) {
  test(`invalid terminal evidence cannot poison retry: ${JSON.stringify(patch)}`, t => {
    const { open, publish, apply, record } = setup(t)
    const original = structuredClone(record.snapshot)
    const first = open(() => {
      publish(999)
      Object.assign(record.snapshot, patch)
      return true
    }).start(admin, input)
    assert.deepEqual([first.reportSequence, first.reportObservedAt], [null, null])
    record.snapshot = original
    publish(11)
    assert.equal(open(apply).retry(admin, { ...input, retryOf: first.attemptId }).status, 'compliant')
  })
}
