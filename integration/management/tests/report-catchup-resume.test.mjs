import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createAuditQueues } from './report-catchup-audit.mjs'
import { createLedger } from './report-catchup-receipts.mjs'
import { parseMode } from './report-catchup.mjs'
import { prepareQueue, readVerifiedQueue, restoreQueue } from './report-catchup-resume.mjs'

function queueFixture(t) {
  const directory = mkdtempSync(join(tmpdir(), 'rete-catchup-queue-test-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  const path = join(directory, 'queue.ndjson')
  const devices = [
    { id: 'pc-0001', generation: 1, fingerprint: 'a'.repeat(64) },
    { id: 'pc-0002', generation: 2, fingerprint: 'b'.repeat(64) },
  ]
  const ledger = createLedger(devices, 2)
  const audits = createAuditQueues(devices, 2)
  const { lines, manifest } = prepareQueue(ledger, audits, 4)
  const write = (rows, ending = '\n') => writeFileSync(path, rows.join('\n') + ending)
  return { ledger, audits, lines, write, read: () => readVerifiedQueue(path, manifest, 4) }
}

test('outage mode is explicit and rejects mixed flags', () => {
  assert.equal(parseMode([]), 'smoke')
  assert.equal(parseMode(['--full']), 'full')
  assert.equal(parseMode(['--outage-full']), 'outage-full')
  assert.throws(() => parseMode(['--full', '--outage-full']), /Usage:/)
})

test('verified rows replace in-memory report and audit inputs', t => {
  const { ledger, audits, lines, write, read } = queueFixture(t)
  write(lines)
  const rows = read()
  restoreQueue(ledger, audits, rows)
  for (const [index, { report, audit }] of rows.entries()) {
    const entry = ledger.backlog[index]
    assert.equal(entry.item, report)
    assert.equal(entry.queue.items[report.sequence - 1], report)
    assert.equal(audits.find(queue => queue.id === audit.id).records[audit.sequence - 1], audit.record)
    assert.deepEqual(rows[index], JSON.parse(lines[index]))
  }
})

test('queue rejects missing, extra, duplicated, reordered and incomplete rows', t => {
  const { lines, write, read } = queueFixture(t)
  const [first, second, ...tail] = lines
  for (const corrupt of [lines.slice(1), [...lines, first]]) {
    write(corrupt)
    assert.throws(read, /stored queue count mismatch/)
  }
  for (const corrupt of [[first, first, ...tail], [second, first, ...tail]]) {
    write(corrupt)
    assert.throws(read, /stored queue row mismatch/)
  }
  write(lines, '')
  assert.throws(read, /unterminated queue row/)
})

test('original manifest rejects report and audit field or digest mismatches', t => {
  const { lines, write, read } = queueFixture(t)
  for (const change of [
    row => { row.report.generation++ },
    row => { row.report.sequence++ },
    row => { row.report.body.version = '2.0.0' },
    row => { row.report.digest = '0'.repeat(64) },
    row => { row.report.fingerprint = 'c'.repeat(64) },
    row => { row.audit.record.timestamp++ },
    row => { row.audit.record.hash = '0'.repeat(64) },
  ]) {
    const row = JSON.parse(lines[0])
    change(row)
    write([JSON.stringify(row), ...lines.slice(1)])
    assert.throws(read, /stored queue row mismatch at 1/)
  }
})
