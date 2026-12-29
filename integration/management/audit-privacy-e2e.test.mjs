import assert from 'node:assert/strict'
import test from 'node:test'
import { createDeviceAuditReplay } from './device-audit-replay.mjs'
import { makeAuditRecord } from './registry/device-audit-fixture.mjs'
import { start, viewer } from './tests/relay-alerts-fixture.mjs'
import {
  day, foreignOperator, login, neighbor, operator, privacyFixture, query, remoteViewer, scope,
} from './tests/audit-privacy-fixture.mjs'

const forbiddenFields = {
  account: 'PRD542-FORBIDDEN-ACCOUNT',
  filename: 'PRD542-FORBIDDEN-FILENAME.txt',
  address: 'prd542-forbidden-address.invalid',
  port: 54239,
  body: 'PRD542-FORBIDDEN-BODY',
  actor: operator.subject,
  issuer: operator.issuer,
}

function assertPrivate(value) {
  const walk = entry => {
    if (entry && typeof entry === 'object') {
      for (const [key, item] of Object.entries(entry)) {
        assert.equal(Object.hasOwn(forbiddenFields, key), false, key)
        walk(item)
      }
    } else {
      for (const marker of Object.values(forbiddenFields)) {
        assert.ok(typeof marker === 'string' && typeof entry === 'string'
          ? !entry.includes(marker) : entry !== marker, String(marker))
      }
    }
  }
  walk(value)
}

function deviceRow(record, sequence, receivedAt) {
  const { timestamp, event, module, reason } = record
  return { source: 'device', sequence, receivedAt, timestamp, event, module, reason }
}

test('PRD-542 rejects device secrets and reconciles query, export, expiry and replay in SQLite', async t => {
  const f = privacyFixture(t)
  const first = makeAuditRecord(undefined, { event: 8, module: 'files.manager', summary: [42, 2] })
  const second = makeAuditRecord(first.hash, { event: 8, module: 'net.port-forward', summary: [43, 3] })
  const prefix = { next: 3, head: second.hash }
  const preview = (range = query) => f.audit.preview(operator, login, range)
  const exportPreview = entry => f.audit.export(operator, login, entry.previewId)
  const forbidden = { status: 403, code: 'forbidden' }

  for (const [key, marker] of Object.entries(forbiddenFields)) {
    assert.throws(() => f.submit(1, [{ ...first, [key]: marker }]),
      { status: 400, code: 'invalid-audit' }, key)
  }
  assert.deepEqual(f.records(), [])
  assert.deepEqual(f.db.prepare('SELECT * FROM device_audit_tips').all(), [])
  for (const [batch, accepted, duplicate, next, head] of [
    [[first], 1, 0, 2, first.hash],
    [[first, second], 1, 1, prefix.next, prefix.head],
    [[first, second], 0, 2, prefix.next, prefix.head],
  ]) {
    const receipt = f.submit(1, batch)
    assert.deepEqual(receipt, { accepted, duplicate, next, head })
    assertPrivate(receipt)
  }
  assert.deepEqual(f.records().map(row => [row.organization, row.id, row.sequence, row.received_at]),
    [[scope.organization, scope.id, 1, start], [scope.organization, scope.id, 2, start]])
  const stored = f.records().map(row => JSON.parse(row.record))
  assert.deepEqual(stored, [first, second])
  assertPrivate(stored)
  f.submit(1, [makeAuditRecord(undefined, { event: 2 })], neighbor)
  assert.deepEqual(f.receipts(), [])
  assert.deepEqual(f.lifecycle.record(scope), prefix)

  for (const actor of [viewer, remoteViewer]) {
    assert.throws(() => f.audit.preview(actor, login, query), forbidden)
  }
  const noMembership = { status: 403, code: 'no-membership' }
  assert.throws(() => f.audit.preview(foreignOperator, login, query), noMembership)
  assert.throws(() => f.foreign.preview(operator, login, query), noMembership)
  const foreign = f.foreign.preview(foreignOperator, login, query)
  assert.deepEqual(foreign.rows, [])
  assert.deepEqual(f.foreign.export(foreignOperator, login, foreign.previewId), { version: 1, rows: [] })

  const selected = preview()
  for (const actor of [viewer, remoteViewer]) {
    assert.throws(() => f.audit.export(actor, login, selected.previewId), forbidden)
  }
  assert.throws(() => f.audit.export(foreignOperator, login, selected.previewId), noMembership)
  assert.throws(() => f.foreign.export(foreignOperator, login, selected.previewId), forbidden)
  assert.deepEqual(f.receipts(), [])
  const expected = [deviceRow(first, 1, start), deviceRow(second, 2, start)]
  assert.deepEqual(selected.rows, expected)
  assertPrivate(selected)
  const exported = exportPreview(selected)
  assert.deepEqual(exported, { version: 1, rows: expected })
  assertPrivate(exported)
  assert.throws(() => exportPreview(selected), forbidden)
  const [receipt] = f.receipts()
  assert.equal(f.receipts().length, 1)
  assert.deepEqual([receipt.outcome, receipt.issuer, receipt.subject, receipt.role,
    receipt.recorded_at, receipt.row_count], ['exported', operator.issuer, operator.subject, 'admin', start, 2])
  const receiptScope = JSON.parse(receipt.scope)
  assert.deepEqual([receiptScope.organization, receiptScope.id, receiptScope.generation, receiptScope.site],
    [scope.organization, scope.id, scope.generation, 'a'])
  assertPrivate(receiptScope)

  const stale = preview()
  const update = f.db.prepare(`UPDATE device_audit_records SET record = ?
    WHERE organization = ? AND id = ? AND generation = ? AND sequence = 1`)
  const replaceFirst = record => update.run(JSON.stringify(record), scope.organization, scope.id, scope.generation)
  assert.equal(replaceFirst({ ...first, reason: 1 }).changes, 1)
  assert.throws(() => preview(), { status: 503, code: 'unavailable' })
  assert.throws(() => exportPreview(stale), { status: 503, code: 'unavailable' })
  assert.throws(() => f.lifecycle.verify(scope), { status: 409, code: 'audit-conflict' })
  assert.equal(replaceFirst(first).changes, 1)
  assert.deepEqual(f.receipts().map(row => [row.outcome, row.row_count, row.scope === null]),
    [['exported', 2, false], ['unavailable', 0, true]])
  assert.deepEqual(exportPreview(preview({ ...query, from: start + 1 })), { version: 1, rows: [] })

  t.mock.timers.setTime(start + day)
  const suffix = makeAuditRecord(second.hash, { event: 1 })
  const tip = { next: 4, head: suffix.hash }
  assert.deepEqual(f.submit(3, [suffix]), { accepted: 1, duplicate: 0, ...tip })
  assert.deepEqual(f.lifecycle.record(scope), tip)
  const beforeExpiry = preview()
  assert.deepEqual(f.lifecycle.expire(scope, { days: 1 }), { expired: 2, anchor: prefix, ...tip })
  assert.throws(() => exportPreview(beforeExpiry), forbidden)
  const retained = f.records()
  assert.deepEqual(retained.map(row => [row.id, row.sequence]), [[scope.id, 3], [neighbor.id, 1]])
  const evidence = f.ledger.prepare(`SELECT next, head, confirmed FROM device_audit_expiry_evidence
    WHERE organization = $organization AND id = $id AND generation = $generation ORDER BY confirmed`).all(scope)
  assert.deepEqual(evidence.map(row => ({ ...row })), [
    { ...prefix, confirmed: 0 }, { ...prefix, confirmed: 1 },
  ])
  const receiptRanges = f.ledger.prepare(`SELECT first, next, digest FROM device_audit_receipts
    WHERE organization = $organization AND id = $id AND generation = $generation ORDER BY first, next`).all(scope)
  assert.deepEqual(receiptRanges.map(row => [row.first, row.next]), [[1, 3], [1, 4], [3, 4]])
  for (const row of receiptRanges) assert.match(row.digest, /^[a-f0-9]{64}$/)
  assertPrivate(receiptRanges)

  const replayReceipts = []
  const replay = createDeviceAuditReplay({
    scope, approvedRecords: [first, second, suffix],
    transport(key, body) {
      assert.deepEqual(key, scope)
      assert.equal(body.first, 1)
      const ack = f.submit(body.first, body.records)
      replayReceipts.push(ack)
      return ack
    },
  })
  assert.deepEqual(await replay.step(), { status: 'complete', checkpoint: { scope, ...tip } })
  assert.deepEqual(replayReceipts, [{ accepted: 0, duplicate: 3, ...tip }])
  assertPrivate(replayReceipts)
  assert.deepEqual(f.records(), retained)
  assert.deepEqual(f.lifecycle.verify(scope), { checkpoint: tip, anchor: prefix, expired: 2 })
  const updateReceiptTime = f.db.prepare(`UPDATE device_audit_records SET received_at = ?
    WHERE organization = ? AND id = ? AND generation = ? AND sequence = 3`)
  const setReceiptTime = time => updateReceiptTime.run(time, scope.organization, scope.id, scope.generation)
  assert.equal(setReceiptTime(start + day + 1).changes, 1)
  assert.throws(() => f.lifecycle.verify(scope), { status: 409, code: 'audit-conflict' })
  assert.throws(() => f.lifecycle.expire(scope, { days: 1 }), { status: 409, code: 'audit-conflict' })
  assert.equal(setReceiptTime(start + day).changes, 1)
  assert.deepEqual(f.lifecycle.verify(scope), { checkpoint: tip, anchor: prefix, expired: 2 })
  assert.deepEqual(f.records(), retained)
  assert.equal(f.lifecycle.expire(scope, { days: 1 }).expired, 0)
  const expiredWindow = preview({ ...query, until: start + day })
  assert.deepEqual(expiredWindow.rows, [])
  assert.deepEqual(exportPreview(expiredWindow), { version: 1, rows: [] })
  const remaining = exportPreview(preview())
  assert.deepEqual(remaining, { version: 1, rows: [deviceRow(suffix, 3, start + day)] })
  assertPrivate(remaining)
})
