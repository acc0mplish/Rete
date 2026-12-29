import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { createPatchOperation } from './registry/patch-operation.mjs'

const principal = 'fixture-admin'
const query = {
  organizationId: 'fixture-org', scopeRevision: 'fixture-scope', approvalRevision: 'fixture-policy',
  deviceId: 'fixture-device', productId: 'fixture-product', generation: 1,
}
const start = { ...query, targetVersion: '2' }

function setup(t, change = () => {}) {
  const dir = mkdtempSync(join(tmpdir(), 'rete-fixture-patch-'))
  const inventory = join(dir, 'inventory.json')
  writeFileSync(inventory, JSON.stringify('1'))
  const db = new DatabaseSync(join(dir, 'patch.sqlite'))
  t.after(() => {
    db.close()
    rmSync(dir, { recursive: true, force: true })
  })
  let time = 100
  let calls = 0
  const siteId = 'fixture-site'
  const record = {
    ...query, siteId, allowed: true, activity: 'active', reportSequence: 1,
    allowedProducts: new Set([query.productId]),
    baseline: { productId: query.productId, approvalRevision: query.approvalRevision, approved: true, versions: ['2', '3'] },
    snapshot: {
      deviceId: query.deviceId, generation: 1, observedAt: 99,
      software: [{ productId: query.productId, version: '1' }],
      os: 'linux', arch: 'x64', memoryBand: '4-to-8-gib',
    },
  }
  const operation = createPatchOperation({
    db, now: () => time, maxAgeMs: 20,
    scope: actor => ({
      admin: actor === principal && record.access !== false, organizationId: query.organizationId,
      revision: query.scopeRevision, allowed: new Set([siteId]),
    }),
    lookupScoped: () => record,
    applyFixture(target) {
      calls++
      assert.deepEqual(target, { ...start, siteId, attemptId: 1 })
      writeFileSync(inventory, JSON.stringify(target.targetVersion))
      record.reportSequence++
      record.snapshot.observedAt = ++time
      record.snapshot.software[0].version = target.targetVersion
      change(record, inventory)
      return true
    },
    readFixture: () => JSON.parse(readFileSync(inventory, 'utf8')),
  })
  return { operation, record, calls: () => calls }
}

test('fixture, fresh ordered report and current policy must agree', t => {
  const { operation, record } = setup(t)
  const result = operation.start(principal, start)
  assert.equal(result.status, 'compliant')
  assert.equal(result.beforeVersion, '1')
  assert.equal(result.targetVersion, '2')
  assert.equal(result.fixtureVersion, '2')
  assert.equal(result.reportVersion, '2')
  assert.equal(result.activity, 'active')
  assert.equal(result.reboot, 'deferred')
  const read = { ...query, attemptId: result.attemptId }
  record.activity = 'idle'
  assert.equal(operation.read(principal, read).activity, 'idle')
  record.activity = undefined
  assert.equal(operation.read(principal, read).activity, 'unknown')
  assert.equal(operation.read(principal, read).reboot, 'deferred')
  assert.deepEqual(Object.keys(operation).sort(), ['read', 'retry', 'start'])
})

test('scope, policy, generation, time and report sequence gate fixture apply', t => {
  const { operation, record, calls } = setup(t)
  assert.throws(() => operation.start('fixture-viewer', start), { code: 'forbidden' })
  assert.throws(() => operation.start(principal, { ...start, scopeRevision: 'fixture-old' }), { code: 'forbidden' })
  assert.throws(() => operation.start(principal, { ...start, reboot: true }), { code: 'invalid-query' })
  assert.throws(() => operation.start(principal, { ...start, generation: 2 }), { code: 'generation-mismatch' })
  assert.throws(() => operation.start(principal, { ...start, targetVersion: '4' }), { code: 'target-not-approved' })
  record.reportSequence = undefined
  assert.throws(() => operation.start(principal, start), { code: 'report-order-unavailable' })
  record.reportSequence = 1
  record.snapshot.observedAt = 80
  assert.throws(() => operation.start(principal, start), { code: 'stale-report' })
  assert.equal(calls(), 0)
})

for (const [name, change, status, reason] of [
  ['approved but wrong version', record => { record.snapshot.software[0].version = '3' }, 'failed', 'verification-failed'],
  ['fixture mismatch', (_, file) => writeFileSync(file, JSON.stringify('1')), 'failed', 'verification-failed'],
  ['fixture read throws', (_, file) => writeFileSync(file, '{'), 'unknown', 'fixture-read-unconfirmed'],
  ['approval revoked', record => { record.baseline.approved = false }, 'unknown', 'baseline-unapproved'],
  ['sequence reused', record => { record.reportSequence-- }, 'unknown', 'report-not-newer'],
  ['post-apply timestamp replayed', record => { record.snapshot.observedAt = 100 }, 'unknown', 'report-not-newer'],
]) {
  test(name, t => {
    const { operation } = setup(t, change)
    const result = operation.start(principal, start)
    assert.equal(result.status, status)
    assert.equal(result.reason, reason)
    assert.equal(result.reboot, 'deferred')
  })
}

for (const [name, change, code] of [
  ['access withdrawn', record => { record.access = false }, 'forbidden'],
  ['device denied', record => { record.allowed = false }, 'not-found'],
  ['product removed', record => record.allowedProducts.clear(), 'not-found'],
  ['approval changed', record => { record.approvalRevision = 'fixture-new-policy' }, 'approval-changed'],
  ['installation replaced', record => { record.generation++ }, 'generation-mismatch'],
]) {
  test(`${name} during apply denies start and read without losing evidence`, t => {
    const { operation, record } = setup(t, change)
    const read = { ...query, attemptId: 1 }
    for (const action of [() => operation.start(principal, start), () => operation.read(principal, read)]) {
      assert.throws(action, error => {
        assert.equal(error.code, code)
        assert.deepEqual(Object.keys(error).sort(), ['code', 'status'])
        assert.equal(error.message, code)
        return true
      })
    }
    Object.assign(record, query, { access: true, allowed: true })
    record.allowedProducts.add(query.productId)
    const evidence = operation.read(principal, read)
    assert.equal(evidence.status, 'unknown')
    assert.equal(evidence.inProgress, false)
    assert.equal(evidence.beforeVersion, '1')
    assert.equal(evidence.fixtureVersion, '2')
  })
}
