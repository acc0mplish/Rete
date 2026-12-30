import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { performance } from 'node:perf_hooks'
import { mock } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'
import { ordinaryReport, preparePending, receivedControl, reconcileWork, recoveryRegistry,
  replayAudit, verifyOrdinaryReports } from './report-recovery-operations.mjs'
import { openRecoveryQueue, queueManifest } from './report-recovery-queue.mjs'

const outageMs = 30 * 60_000
const deadlineMs = 10 * 60_000
const reportIntervalMs = 50

export function parseMode(args) {
  if (!args.length) return 'smoke'
  if (args.length === 1 && args[0] === '--full') return 'full'
  throw new Error('Usage: node integration/management/tests/report-recovery-window.mjs [--full]')
}

export function verifyTiming(arrivals, expected) {
  assert.equal(arrivals.length, expected, 'missing or duplicate ordinary reports')
  const gaps = arrivals.map((time, index) => time - (arrivals[index - 1] ?? 0))
  const maxLatenessMs = Math.max(...arrivals.map((time, index) => {
    const lateness = time - (index + 1) * reportIntervalMs
    assert.ok(lateness >= 0 && lateness <= 40, 'ordinary report missed its 50 ms slot')
    return lateness
  }))
  return {
    targetPerSecond: 1000 / reportIntervalMs, accepted: arrivals.length,
    achievedPerSecond: arrivals.length * 1000 / arrivals.at(-1),
    minGapMs: Math.min(...gaps), maxGapMs: Math.max(...gaps), maxLatenessMs,
  }
}

async function waitUntil(due) {
  while (performance.now() < due) await sleep(Math.ceil(due - performance.now()))
}

async function drain(registry, queue, pending, full) {
  const arrivals = [], work = []
  const ticksPerItem = full ? 5 : 1
  const ticks = pending * ticksPerItem
  let auditRecords = 0, auditBatches = 0, checkpoint, received
  const started = performance.now()
  for (let tick = 1; tick <= ticks; tick++) {
    const due = tick * reportIntervalMs
    if (full) await waitUntil(started + due)
    arrivals.push(full ? performance.now() - started : due)
    ordinaryReport(registry, tick)
    if (tick === 1) received = receivedControl(registry)
    if (tick % ticksPerItem === 0) {
      queue.drainOne(tick / ticksPerItem, item => {
        if (item.kind === 'work') work.push(reconcileWork(registry, item))
        else {
          assert.equal(item.kind, 'audit')
          assert.equal(item.body.first, auditRecords + 1, 'queued audit sequence gap')
          checkpoint = replayAudit(registry, item)
          auditRecords += checkpoint.accepted
          auditBatches++
        }
      })
    }
  }
  return { work, received, auditRecords, auditBatches, checkpoint, normal: verifyTiming(arrivals, ticks) }
}

export async function runRecoveryWindow({ full = false } = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'rete-report-recovery-window-'))
  const registryPath = join(directory, 'registry.sqlite')
  const queuePath = join(directory, 'pending.sqlite')
  const batches = full ? 12 : 2
  let registry, queue
  try {
    if (!full) mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 0, 1) })
    registry = recoveryRegistry(registryPath)
    const items = preparePending(registry, batches)
    const manifest = queueManifest(items)
    const expectedHead = items.at(-1).body.records.at(-1).hash
    queue = openRecoveryQueue(queuePath, items)
    const queued = queue.verify(manifest)
    queue.close()
    queue = undefined
    registry.close()
    registry = undefined

    const holdStarted = performance.now()
    const wallStarted = Date.now()
    if (full) await waitUntil(holdStarted + outageMs)
    else mock.timers.setTime(wallStarted + outageMs)
    const recoveryStarted = performance.now()
    const holdWallMs = Date.now() - wallStarted
    const holdMonotonicMs = full ? recoveryStarted - holdStarted : null
    assert.ok(holdWallMs >= outageMs, 'outage clock did not advance by 30 minutes')
    if (full) assert.ok(holdMonotonicMs >= outageMs, 'real outage was shorter than 30 minutes')

    queue = openRecoveryQueue(queuePath)
    const reopened = queue.verify(manifest)
    registry = recoveryRegistry(registryPath)
    const result = await drain(registry, queue, reopened, full)
    const pending = queue.verify([])
    const workIds = [...result.work, result.received].map(row => row.operationId)
    assert.equal(new Set(workIds).size, 3, 'missing or duplicate registry operation IDs')
    assert.deepEqual(result.work.map(row => row.operationId), manifest.slice(0, 2).map(row => row.key))
    assert.equal(result.auditBatches, batches)
    assert.equal(result.auditRecords, batches * 4)
    assert.equal(result.checkpoint.next, result.auditRecords + 1)
    assert.equal(result.checkpoint.head, expectedHead)
    verifyOrdinaryReports(registry, result.normal.accepted)
    const recoveryMs = full ? performance.now() - recoveryStarted : null
    if (full) assert.ok(recoveryMs <= deadlineMs, 'recovery exceeded 10 minutes')
    return {
      mode: full ? 'full' : 'smoke', simulated: !full,
      outage: { requiredMs: outageMs, clockElapsedMs: holdWallMs, realElapsedMs: holdMonotonicMs },
      queue: { queued, reopened, drained: reopened - pending, pending },
      work: { held: result.work, receivedControl: result.received },
      audit: { batches: result.auditBatches, accepted: result.auditRecords,
        duplicateRecordsVerified: result.auditRecords, next: result.checkpoint.next, head: expectedHead },
      normal: result.normal,
      recovery: { realElapsedMs: recoveryMs, deadlineMs, withinBudget: full ? true : null },
    }
  } finally {
    try {
      queue?.close()
    } finally {
      try {
        registry?.close()
      } finally {
        if (!full) mock.timers.reset()
        rmSync(directory, { recursive: true, force: true })
      }
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    console.log(JSON.stringify(await runRecoveryWindow({ full: parseMode(process.argv.slice(2)) === 'full' })))
  } catch (error) {
    console.error(error.stack)
    process.exitCode = 1
  }
}
