import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { TransferQueueModel } from '../../client/src/lib/transfer-queue.ts'
import { TRANSFER_CHUNK } from '../../client/src/lib/transfer-stage.ts'
import { actorHash } from './registry/receipts.mjs'
import { createTransferAuditStore } from './registry/transfer-audit.mjs'

const operationId = '00000000-0000-4000-8000-000000000001'
const retryId = '00000000-0000-4000-8000-000000000002'
const scope = {
  organizationId: 'fixture-org', siteId: 'fixture-site', id: 'fixture-device', generation: 2,
  binding: '00000000-0000-4000-8000-000000000003',
}
const device = { kind: 'device', scope }
const reader = { kind: 'organization-reader', scope }
const administrator = { kind: 'administrator', scope }
const actor = actorHash({ issuer: 'fixture-issuer', subject: 'fixture-subject', id: 'fixture-admin' })
const access = {
  filePolicy: 'allow', direction: 'download', route: 'direct',
  negotiated: { independent: true, clipboard: true },
}
const totals = (count = 0, bytes = 0) => ({ count, bytes })
const summary = (decision, approved, complete, terminal = {}) => ({
  decision, approved, complete, failed: totals(), cancelled: totals(), revoked: totals(), ...terminal,
})

function fixture(t) {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  const receipts = new Map()
  const store = createTransferAuditStore(db, { resolveReceipt: id => receipts.get(id) })
  const receipt = (id, expected) => receipts.set(id, { operationId: id, scope, actorHash: actor, summary: expected })
  return { db, store, receipt, receipts }
}

for (const outcome of ['complete', 'failed', 'cancelled', 'revoked']) {
  test(`queue ${outcome} reaches scoped storage and administrator ledger`, async t => {
    const { store, receipt } = fixture(t)
    const size = TRANSFER_CHUNK + 1
    let failSecond = outcome === 'failed'
    const model = new TransferQueueModel([2, size, 3].map((bytes, index) => ({
      origin: 'independent', size: bytes, path: ['private-folder', `private-file-${index}`],
    })), access, async (id, _route, offset, length) => {
      if (id === 1 && offset && failSecond) throw new Error('private-error')
      return new Uint8Array(length).fill(65)
    })
    model.subscribe(() => {
      if (model.snapshot()[1]?.bytes !== TRANSFER_CHUNK) return
      if (outcome === 'cancelled') model.cancel()
      if (outcome === 'revoked') model.setAccess({ ...access, filePolicy: 'deny' })
    })
    assert.equal(await model.approve([0, 1, 2], 'start'), true)

    const approved = totals(3, size + 5)
    const expected = {
      complete: summary('approved', approved, approved),
      failed: summary('approved', approved, totals(2, 5), { failed: totals(1, TRANSFER_CHUNK) }),
      cancelled: summary('approved', approved, totals(1, 2), { cancelled: totals(2, TRANSFER_CHUNK) }),
      revoked: summary('approved', approved, totals(1, 2), { revoked: totals(2, TRANSFER_CHUNK) }),
    }[outcome]
    receipt(operationId, expected)
    const payload = JSON.parse(JSON.stringify(model.auditSummaries()[0]))
    assert.deepEqual(payload, expected)
    assert.deepEqual(store.collect(device, operationId, payload), { accepted: 1, duplicate: 0 })
    const ledger = store.readLedger(administrator, operationId)
    assert.deepEqual(store.collect(device, operationId, payload), { accepted: 0, duplicate: 1 })
    const saved = store.readSummary(reader, operationId)
    assert.deepEqual(saved, expected)
    assert.deepEqual(store.readSummary(administrator, operationId), expected)
    assert.ok(Object.isFrozen(saved) && Object.isFrozen(saved[outcome]))
    assert.doesNotMatch(JSON.stringify(saved), /private|actor|fixture-|scope|operationId/)
    assert.throws(() => store.readLedger(reader, operationId), { status: 403 })
    assert.equal(ledger.operationId, operationId)
    assert.equal(ledger.action, 'transfer-audit-collected')
    assert.equal(ledger.actorHash, actor)
    assert.ok(Number.isFinite(Date.parse(ledger.recordedAt)))
    assert.deepEqual(store.readLedger(administrator, operationId), ledger)

    if (outcome === 'failed') {
      failSecond = false
      assert.equal(await model.approve([1], 'retry'), true)
      const expectedRetry = summary('retryApproved', totals(1, size), totals(1, size))
      receipt(retryId, expectedRetry)
      assert.deepEqual(store.collect(device, retryId, model.auditSummaries()[1]), { accepted: 1, duplicate: 0 })
      assert.deepEqual(store.readSummary(reader, retryId), expectedRetry)
      assert.deepEqual(store.readSummary(reader, operationId), expected)
    }
  })
}

test('denied queue and management requests cannot append or leak data', async t => {
  const { db, store, receipt, receipts } = fixture(t)
  const model = new TransferQueueModel([{ origin: 'independent', path: ['private'], size: 1 }],
    { ...access, filePolicy: 'deny' }, async () => assert.fail('denied read'))
  assert.equal(await model.approve([0], 'start'), false)
  assert.deepEqual(model.auditSummaries(), [])
  const expected = summary('approved', totals(1, 1), totals(1, 1))
  assert.throws(() => store.collect(device, operationId, expected), { status: 403 })
  receipt(operationId, expected)

  for (const change of [
    { organizationId: 'other-org' }, { siteId: 'other-site' }, { id: 'other-device' },
    { generation: 3 }, { binding: retryId },
  ]) {
    const other = { ...scope, ...change }
    assert.throws(() => store.collect({ ...device, scope: other }, operationId, expected), { status: 403 })
    assert.throws(() => store.readSummary({ ...reader, scope: other }, operationId), { status: 404 })
  }
  for (const field of ['filename', 'body', 'identity', 'device', 'actorHash']) {
    assert.throws(() => store.collect(device, operationId, { ...expected, [field]: 'private' }), { status: 400 })
  }
  assert.throws(() => store.collect(device, operationId, {
    ...expected, complete: { ...expected.complete, path: 'private' },
  }), { status: 400 })
  const different = summary('approved', totals(1, 2), totals(1, 2))
  assert.throws(() => store.collect(device, operationId, different), { status: 409 })
  assert.throws(() => store.readSummary(reader, operationId), { status: 404 })
  assert.throws(() => store.readLedger(administrator, operationId), { status: 404 })

  db.exec(`CREATE TRIGGER drop_ledger BEFORE INSERT ON transfer_audit_admin
    BEGIN SELECT RAISE(IGNORE); END;`)
  assert.throws(() => store.collect(device, operationId, expected), { status: 503 })
  assert.equal(db.prepare('SELECT count(*) AS n FROM transfer_audit_summary').get().n, 0)
  assert.equal(db.prepare('SELECT count(*) AS n FROM transfer_audit_admin').get().n, 0)
  db.exec('DROP TRIGGER drop_ledger')

  assert.deepEqual(store.collect(device, operationId, expected), { accepted: 1, duplicate: 0 })
  assert.deepEqual(store.collect(device, operationId, expected), { accepted: 0, duplicate: 1 })
  receipt(operationId, different)
  assert.throws(() => store.collect(device, operationId, different), { status: 409 })
  receipts.delete(operationId)
  assert.throws(() => store.collect(device, operationId, expected), { status: 403 })
  assert.throws(() => store.readSummary({ ...reader, scope: { ...scope, generation: 3 } }, operationId), { status: 404 })
  for (const context of [reader, administrator]) {
    assert.deepEqual(store.readSummary(context, operationId), expected)
    assert.throws(() => store.readSummary({ ...context, revoked: true }, operationId), { status: 403 })
    const other = { ...scope, organizationId: 'other-org' }
    assert.throws(() => store.readSummary({ ...context, scope: other }, operationId), { status: 404 })
  }
  assert.throws(() => store.readSummary(device, operationId), { status: 403 })
  assert.throws(() => store.readLedger({ ...administrator, revoked: true }, operationId), { status: 403 })
  assert.equal(db.prepare('SELECT count(*) AS n FROM transfer_audit_summary').get().n, 1)
  assert.equal(db.prepare('SELECT count(*) AS n FROM transfer_audit_admin').get().n, 1)
})
