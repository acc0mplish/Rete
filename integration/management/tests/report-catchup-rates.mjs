import assert from 'node:assert/strict'
import { performance } from 'node:perf_hooks'
import { setTimeout as sleep } from 'node:timers/promises'
import { planAuditBatches, submitAuditBatch } from './report-catchup-audit.mjs'
import { createNormalItem, replayReport } from './report-catchup-receipts.mjs'

const wallClock = { now: () => performance.now(), sleep }

export async function recover(fixture, ledger, auditQueues, profile, outage, clock = wallClock) {
  const auditPlan = planAuditBatches(auditQueues, 10)
  const totalAudits = auditPlan.reduce((sum, batch) => sum + batch.records.length, 0)
  const started = clock.now()
  let virtualMs = 0, reportIndex = 0, batchIndex = 0, auditScheduled = 0, auditAccepted = 0
  let normalSent = 0, normalCursor = 0, normalStart = 0
  let cutMs = 0
  const ready = [], readySet = new Set()
  const elapsed = () => profile.full ? clock.now() - started : virtualMs
  const backlogLeft = () => ledger.backlog.length - reportIndex
  const auditLeft = () => totalAudits - auditAccepted
  const normalDue = () => normalStart + (normalSent + 1) * 1000 / profile.normalRate
  // Each normal write must complete within one period (50 ms at 20/s)
  // of its own scheduled time. Include the final writes after the drain cut.
  const periodMs = 1000 / profile.normalRate
  let maxLatenessMs = 0
  function normalsThrough(cut) {
    while (ready.length && normalDue() <= cut) {
      const due = normalDue()
      const device = ready[normalCursor++ % ready.length]
      replayReport(ledger, createNormalItem(ledger, device), fixture.registry)
      normalSent++
      maxLatenessMs = Math.max(maxLatenessMs, elapsed() - due)
    }
  }
  // For a schedule starting at zero, stagger the first device into the
  // first period. Subsequent devices retain the original cumulative rate.
  const firstCount = ledger.backlog[0]?.queue.items.length ?? 0
  const reportDue = () => (reportIndex + 1) * (!outage && reportIndex < firstCount
    ? Math.min(1000 / profile.backlogRate, periodMs / firstCount) : 1000 / profile.backlogRate)
  while (backlogLeft() > 0 || auditLeft() > 0) {
    const choices = []
    if (reportIndex < ledger.backlog.length) choices.push(reportDue())
    if (batchIndex < auditPlan.length)
      choices.push((auditScheduled + auditPlan[batchIndex].records.length) * 1000 / profile.auditRate)
    if (ready.length > 0) choices.push(normalDue())
    assert.ok(choices.length > 0, 'no catch-up work scheduled')
    const due = Math.min(...choices)
    if (profile.full) {
      const waitMs = due - (clock.now() - started)
      if (waitMs > 0) await clock.sleep(Math.ceil(waitMs))
    } else virtualMs = Math.max(virtualMs, due)
    const now = elapsed()
    normalsThrough(now)
    if (reportIndex < ledger.backlog.length && reportDue() <= now + 0.001) {
      const { queue, item } = ledger.backlog[reportIndex++]
      replayReport(ledger, item, fixture.registry, queue)
      if (queue.offset === queue.items.length && !readySet.has(queue.device.id)) {
        if (outage && ready.length === 0) normalStart = now
        readySet.add(queue.device.id); ready.push(queue.device)
      }
    }
    if (backlogLeft() || auditLeft()) normalsThrough(elapsed())
    if (batchIndex < auditPlan.length &&
           (auditScheduled + auditPlan[batchIndex].records.length) * 1000 / profile.auditRate <= now + 0.001) {
      const batch = auditPlan[batchIndex++]
      const result = submitAuditBatch(fixture.registry, batch)
      auditAccepted += result.accepted
      auditScheduled += batch.records.length
    }
    // Freeze the schedule after the last report and audit writes. Normal replay
    // can itself take time and must never extend its own deadline.
    cutMs = elapsed()
    assert.ok(cutMs <= profile.deadlineMs, 'catch-up deadline exceeded')
    normalsThrough(cutMs)
    assert.ok(maxLatenessMs <= periodMs,
      `normal completion maxLatenessMs=${maxLatenessMs} exceeds ${periodMs} ms at ${elapsed()} ms`)
  }
  const expectedNormal = Math.floor((cutMs - normalStart) * profile.normalRate / 1000)
  assert.equal(ledger.normalAccepted, expectedNormal, 'normal report count mismatch')
  const realElapsedMs = clock.now() - started
  return { maxLatenessMs, latenessLimitMs: periodMs, expectedNormal, cutMs,
    elapsedMs: profile.full ? realElapsedMs : virtualMs, realElapsedMs, auditBatches: batchIndex }
}
