import assert from 'node:assert/strict'
import { performance } from 'node:perf_hooks'
import { recover } from './report-catchup-rates.mjs'
import { pathToFileURL } from 'node:url'
import { resolve } from 'node:path'
import { createCatchupFixture } from './report-catchup-fixture.mjs'
import { queueDuringOutage, verifyResumedWork } from './report-catchup-resume.mjs'
import { auditConflictBatch, auditGapBatch, auditProgress, createAuditQueues,
  verifyAuditDuplicate, verifyAuditFinal } from './report-catchup-audit.mjs'
import { checkReportItem, createLedger, makeReportBody, pendingWork,
  reportDigest, verifiedReceiptCount } from './report-catchup-receipts.mjs'

const profiles = {
  smoke: { full: false, rounds: 1, backlogRate: 200, auditRate: 200, normalRate: 20, deadlineMs: 600_000 },
  full: { full: true, rounds: 30, backlogRate: 200, auditRate: 200, normalRate: 20, deadlineMs: 600_000 },
}

export function parseMode(args) {
  if (args.length > 1 || args.some(arg => !['--full', '--outage-full'].includes(arg)))
    throw new Error('Usage: node integration/management/tests/report-catchup.mjs [--full | --outage-full]')
  return args[0]?.slice(2) ?? 'smoke'
}

function rejectionCode(operation) {
  try { operation(); return 'accepted' } catch (error) { return error.code ?? 'unknown' }
}

function verifyInitial(fixture) {
  let withReports = 0, firstReceipts = 0
  for (const device of fixture.devices) {
    const readiness = fixture.registry.reportReadiness(device.fingerprint,
      { id: device.id, generation: device.generation, localSequence: null })
    assert.equal(readiness.state, 'initial', device.id)
    if (readiness.hasReport) withReports++
    const detail = fixture.registry.detail(fixture.admin, device.id, false, false, false, false, false, false, true)
    if (detail.device.firstReceipt !== null) firstReceipts++
  }
  return { devices: fixture.devices.length, withReports, firstReceipts }
}

function probeItem(device, kind, sequence, generation = device.generation, digest) {
  const target = generation === device.generation ? device : { ...device, generation }
  const body = makeReportBody(target, sequence)
  return {
    kind, id: device.id, generation, sequence, fingerprint: device.fingerprint, body,
    digest: digest ?? reportDigest(body), taskId: `probe:${kind}:${device.id}:${generation}:${sequence}`,
  }
}

export async function runCatchup({ full = false, outageFull = false } = {}) {
  const profile = full || outageFull ? profiles.full : profiles.smoke
  const fixture = createCatchupFixture()
  try {
    const initial = verifyInitial(fixture)
    const ledger = createLedger(fixture.devices, profile.rounds)
    const auditQueues = createAuditQueues(fixture.devices, profile.rounds)
    const initialPending = pendingWork(ledger)
    const initialAudit = auditProgress(auditQueues)
    const resume = outageFull ? await queueDuringOutage(fixture, ledger, auditQueues) : null
    if (resume) assert.deepEqual(verifyInitial(fixture), { devices: 1200, withReports: 0, firstReceipts: 0 })
    const firstDevice = fixture.devices[0]
    const wrongDevice = { ...firstDevice, generation: firstDevice.generation + 1 }
    const wrongGeneration = rejectionCode(() => fixture.registry.report(firstDevice.fingerprint, makeReportBody(wrongDevice, 1)))
    const auditGap = rejectionCode(() =>
      fixture.registry.deviceAudit(auditQueues[0].fingerprint, auditGapBatch(auditQueues[0])))
    const recovery = await recover(fixture, ledger, auditQueues, profile, resume)
    const progress = auditProgress(auditQueues)
    const finalPending = pendingWork(ledger)
    const duplicateAudit = verifyAuditDuplicate(fixture.registry, auditQueues[0])
    verifyAuditFinal(auditQueues)
    const firstEntry = ledger.backlog[0]
    const probeDevice = firstEntry.queue.device
    const expectedSequence = ledger.next.get(probeDevice.id)
    const gapItem = probeItem(probeDevice, 'gap', expectedSequence + 1)
    const generationItem = probeItem(probeDevice, 'generation', expectedSequence, probeDevice.generation + 1)
    const hashItem = probeItem(probeDevice, 'hash', expectedSequence, probeDevice.generation, '0'.repeat(64))
    const rejectionCodes = {
      duplicateTask: rejectionCode(() => checkReportItem(ledger, firstEntry.item)),
      sequenceGap: rejectionCode(() => checkReportItem(ledger, gapItem)),
      generationMismatch: rejectionCode(() => checkReportItem(ledger, generationItem)),
      hashMismatch: rejectionCode(() => checkReportItem(ledger, hashItem)),
      reportDuplicate: rejectionCode(() => fixture.registry.report(probeDevice.fingerprint, firstEntry.item.body)),
      auditGap, wrongGeneration,
      auditConflict: rejectionCode(() =>
        fixture.registry.deviceAudit(auditQueues[0].fingerprint, auditConflictBatch(auditQueues[0]))),
    }
    const expectedRejections = {
      duplicateTask: 'duplicate-task', sequenceGap: 'sequence-gap', generationMismatch: 'generation-mismatch',
      hashMismatch: 'hash-mismatch', reportDuplicate: 'invalid-sequence', auditGap: 'audit-gap',
      auditConflict: 'audit-conflict', wrongGeneration: 'forbidden',
    }
    for (const [name, code] of Object.entries(expectedRejections)) {
      assert.equal(rejectionCodes[name], code, name)
    }
    let firstReceipts = 0
    for (const device of fixture.devices) {
      const sequence = ledger.next.get(device.id) - 1
      const readiness = fixture.registry.reportReadiness(device.fingerprint, {
        id: device.id, generation: device.generation, localSequence: sequence,
      })
      assert.equal(readiness.state, 'current', device.id)
      assert.equal(readiness.hasReport, true, device.id)
      const detail = fixture.registry.detail(fixture.admin, device.id,
        false, false, false, false, false, false, true)
      assert.equal(detail.device.firstReceipt.generation, device.generation, device.id)
      assert.equal(detail.device.firstReceipt.sequence, 1, device.id)
      firstReceipts++
    }
    assert.equal(finalPending.total, 0)
    assert.equal(progress.pending, 0)
    const expectedWork = ledger.backlogTotal + recovery.expectedNormal
    assert.equal(verifiedReceiptCount(ledger), expectedWork, 'operation receipt count mismatch')
    if (resume) verifyResumedWork(fixture.registry, ledger, auditQueues)
    const elapsedMs = resume ? performance.now() - resume.recoveryStarted : recovery.elapsedMs
    assert.ok(elapsedMs <= profile.deadlineMs, 'catch-up deadline exceeded')
    const rejectionCount = Object.keys(rejectionCodes).length
    return {
      mode: resume ? 'outage-full' : profile.full ? 'full' : 'smoke', realWallClock: profile.full, simulated: !profile.full,
      ...(resume ? { outage: resume.outage } : { modeledOutageMinutes: 30 }),
      backlogPerDevice: profile.rounds, devices: fixture.devices.length,
      initial: { devicesChecked: initial.devices, devicesWithReports: initial.withReports, verifiedFirstReceipts: initial.firstReceipts },
      backlog: { reports: ledger.backlogTotal, audits: initialAudit.expected },
      pending: { initial: { reports: initialPending.backlog, audits: initialAudit.pending },
        final: { reports: finalPending.backlog, audits: progress.pending } },
      replays: { backlogReports: ledger.backlogAccepted, normalReports: ledger.normalAccepted,
        reportCalls: ledger.replays, auditRecords: progress.verified, auditBatches: recovery.auditBatches },
      normal: { targetRatePerSecond: profile.normalRate, expected: recovery.expectedNormal,
        maxLatenessMs: recovery.maxLatenessMs, latenessLimitMs: recovery.latenessLimitMs,
        cutMs: recovery.cutMs, accepted: ledger.normalAccepted,
        achievedRatePerSecond: ledger.normalAccepted / (recovery.elapsedMs / 1000) },
      receipts: { expectedWork, verifiedWork: verifiedReceiptCount(ledger),
        expectedFirstReceipts: fixture.devices.length, verifiedFirstReceipts: firstReceipts },
      audit: { expected: progress.expected, verified: progress.verified, pending: progress.pending,
        duplicateProbe: { accepted: duplicateAudit.accepted, duplicate: duplicateAudit.duplicate, next: duplicateAudit.next } },
      rejections: { checked: rejectionCount, rejected: rejectionCount, codes: rejectionCodes },
      recovery: { elapsedMs, realElapsedMs: resume ? elapsedMs : recovery.realElapsedMs,
        deadlineMs: profile.deadlineMs, withinBudget: elapsedMs <= profile.deadlineMs },
    }
  } finally {
    fixture.close()
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    const mode = parseMode(process.argv.slice(2))
    console.log(JSON.stringify(await runCatchup({ full: mode === 'full', outageFull: mode === 'outage-full' })))
  }
  catch (error) { console.error(error.message); process.exitCode = 1 }
}
