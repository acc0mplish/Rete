import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { closeSync, fsyncSync, openSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { performance } from 'node:perf_hooks'
import { setTimeout as sleep } from 'node:timers/promises'
import { makeReportBody, reportDigest } from './report-catchup-receipts.mjs'

const outageMs = 1_800_000
const intervalMs = 50
const digest = line => createHash('sha256').update(line).digest('hex')

export function prepareQueue(ledger, auditQueues, expectedCount) {
  const audits = auditQueues.flatMap(({ id, generation, fingerprint, records }) =>
    records.map((record, index) => ({ id, generation, fingerprint, sequence: index + 1, record })))
  assert.equal(ledger.backlog.length, expectedCount, 'original report count mismatch')
  assert.equal(audits.length, expectedCount, 'original audit count mismatch')
  const lines = ledger.backlog.map(({ item }, index) => {
    const audit = audits[index]
    assert.ok(item.id === audit.id && item.generation === audit.generation &&
      item.sequence === audit.sequence && item.fingerprint === audit.fingerprint, 'original queue binding mismatch')
    return JSON.stringify({ report: item, audit })
  })
  return { lines, manifest: Object.freeze(lines.map(digest)) }
}

export function readVerifiedQueue(path, manifest, expectedCount) {
  assert.equal(manifest.length, expectedCount, 'manifest count mismatch')
  const fd = openSync(path, 'r')
  try {
    const lines = readFileSync(fd, 'utf8').split('\n')
    assert.equal(lines.pop(), '', 'unterminated queue row')
    assert.equal(lines.length, expectedCount, 'stored queue count mismatch')
    for (const [index, line] of lines.entries()) {
      assert.ok(digest(line) === manifest[index], `stored queue row mismatch at ${index + 1}`)
    }
    return lines.map(line => JSON.parse(line))
  } finally {
    closeSync(fd)
  }
}

export function restoreQueue(ledger, auditQueues, rows) {
  const auditsById = new Map(auditQueues.map(queue => [queue.id, queue]))
  for (const [index, { report, audit }] of rows.entries()) {
    const entry = ledger.backlog[index]
    entry.item = report
    entry.queue.items[report.sequence - 1] = report
    const auditQueue = auditsById.get(audit.id)
    auditQueue.id = audit.id
    auditQueue.generation = audit.generation
    auditQueue.fingerprint = audit.fingerprint
    auditQueue.records[audit.sequence - 1] = audit.record
  }
}

async function waitUntil(due) {
  let remaining = due - performance.now()
  while (remaining > 0) {
    await sleep(Math.ceil(remaining))
    remaining = due - performance.now()
  }
}

export async function queueDuringOutage(fixture, ledger, auditQueues) {
  const expectedCount = 1_200 * 30
  const { lines, manifest } = prepareQueue(ledger, auditQueues, expectedCount)
  const path = join(fixture.directory, 'outage-queue.ndjson')
  fixture.closeRegistry()
  const started = performance.now()
  const fd = openSync(path, 'wx', 0o600)
  try {
    for (const [index, line] of lines.entries()) {
      await waitUntil(started + (index + 1) * intervalMs)
      writeFileSync(fd, line + '\n')
    }
    fsyncSync(fd)
  } finally {
    closeSync(fd)
  }
  await waitUntil(started + outageMs)
  const recoveryStarted = performance.now()
  const rows = readVerifiedQueue(path, manifest, expectedCount)
  restoreQueue(ledger, auditQueues, rows)
  fixture.openRegistry()
  return {
    recoveryStarted,
    outage: { elapsedMs: recoveryStarted - started, minimumMs: outageMs,
      ratePerSecond: 1000 / intervalMs, verifiedReports: rows.length, verifiedAudits: rows.length },
  }
}

export function verifyResumedWork(registry, ledger, auditQueues) {
  for (const { item } of ledger.backlog) {
    const { taskId, id, generation, sequence, digest, kind } = item
    assert.deepEqual(ledger.receipts.get(taskId), { taskId, id, generation, sequence, digest, kind })
  }
  assert.ok(ledger.normalAccepted > 0, 'no normal reports accepted during recovery')
  for (const { device, items } of ledger.queues) {
    const { id, generation } = device
    for (let sequence = items.length + 1; sequence < ledger.next.get(id); sequence++) {
      const taskId = `normal:${id}:${generation}:${sequence}`
      assert.deepEqual(ledger.receipts.get(taskId), {
        taskId, id, generation, sequence, digest: reportDigest(makeReportBody(device, sequence)), kind: 'normal',
      })
    }
  }
  for (const { id, generation, fingerprint, records } of auditQueues) {
    const result = registry.deviceAudit(fingerprint, { id, generation, first: 1, records })
    assert.deepEqual(result, { accepted: 0, duplicate: records.length,
      next: records.length + 1, head: records.at(-1).hash })
  }
}
