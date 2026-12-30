// Opt-in catch-up smoke test. The real wall-clock run is invoked explicitly
// with: node integration/management/tests/report-catchup.mjs --full
import test from 'node:test'
import assert from 'node:assert/strict'
import { parseMode, runCatchup } from './report-catchup.mjs'
import { checkReportItem, createLedger, pendingWork, reportDigest } from './report-catchup-receipts.mjs'

test('catch-up mode parsing defaults to the short smoke profile', () => {
  assert.equal(parseMode([]), 'smoke')
  assert.equal(parseMode(['--full']), 'full')
  assert.throws(() => parseMode(['--all']), /Usage:/)
  assert.throws(() => parseMode(['--full', '--full']), /Usage:/)
})

test('local ledger rejects duplicate tasks, gaps, generations, and hashes', () => {
  const device = { id: 'pc-0001', generation: 1, fingerprint: 'a'.repeat(64) }
  const ledger = createLedger([device], 3)
  const [first, second, third] = ledger.queues[0].items
  assert.equal(checkReportItem(ledger, first).id, device.id)
  ledger.seen.add(first.taskId)
  assert.throws(() => checkReportItem(ledger, first), { code: 'duplicate-task' })
  ledger.seen.delete(first.taskId)
  ledger.next.set(device.id, 2)
  assert.throws(() => checkReportItem(ledger, third), { code: 'sequence-gap' })
  assert.throws(() => checkReportItem(ledger, { ...second, generation: 2 }), { code: 'generation-mismatch' })
  assert.throws(() => checkReportItem(ledger, { ...second, digest: reportDigest({}) }), { code: 'hash-mismatch' })
  assert.deepEqual(pendingWork(ledger), { backlog: 3, normal: 0, total: 3 })
})

test('default deterministic catch-up smoke replays backlog with normal reports', async () => {
  const result = await runCatchup()
  assert.equal(result.mode, 'smoke')
  assert.equal(result.simulated, true)
  assert.equal(result.realWallClock, false)
  assert.equal(result.devices, 1200)
  assert.equal(result.backlogPerDevice, 1)
  assert.equal(result.backlog.reports, 1200)
  assert.equal(result.backlog.audits, 1200)
  assert.deepEqual(result.pending.initial, { reports: 1200, audits: 1200 })
  assert.deepEqual(result.pending.final, { reports: 0, audits: 0 })
  assert.equal(result.replays.backlogReports, 1200)
  assert.equal(result.normal.expected, 120)
  assert.equal(result.replays.normalReports, 120)
  assert.equal(result.replays.reportCalls, result.receipts.verifiedWork)
  assert.equal(result.receipts.expectedWork, result.receipts.verifiedWork)
  assert.equal(result.receipts.expectedFirstReceipts, 1200)
  assert.equal(result.receipts.verifiedFirstReceipts, 1200)
  assert.equal(result.audit.expected, 1200)
  assert.equal(result.audit.verified, 1200)
  assert.equal(result.audit.pending, 0)
  assert.equal(result.audit.duplicateProbe.accepted, 0)
  assert.equal(result.audit.duplicateProbe.duplicate, 1)
  assert.equal(result.rejections.rejected, result.rejections.checked)
  assert.equal(result.rejections.checked, 8)
  assert.equal(result.recovery.withinBudget, true)
  assert.ok(result.recovery.elapsedMs <= result.recovery.deadlineMs)
})
