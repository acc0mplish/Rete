// Opt-in local real-time load fixture for report throughput.
// Usage: node integration/management/tests/report-throughput.mjs [--full]
// In-process createRegistry + SQLite only. No HTTP/HTTPS transfer is exercised.
import assert from 'node:assert/strict'
import { performance } from 'node:perf_hooks'
import { setTimeout as sleep } from 'node:timers/promises'
import {
  createLoadFixture, deviceCount, phasePlans, siteA, siteADeviceCount,
} from './report-throughput-fixture.mjs'

const args = process.argv.slice(2)
if (args.length > 1 || args.some(arg => arg !== '--full')) {
  throw new Error('Usage: node integration/management/tests/report-throughput.mjs [--full]')
}
const full = args.includes('--full')
const plans = phasePlans(full)
const visibilityTimeoutMs = 5000
const maxVisibilityP95Ms = 60000

async function waitUntil(deadline) {
  for (let remaining = deadline - performance.now(); remaining > 0;
    remaining = deadline - performance.now()) {
    // Wake early and recheck the deadline.
    await sleep(Math.max(1, Math.floor(remaining - 1.25)))
  }
}

function percentile(values, fraction) {
  if (values.length === 0) return 0
  const sorted = [...values].sort((left, right) => left - right)
  return sorted[Math.max(0, Math.ceil(fraction * sorted.length) - 1)]
}

function summarize(values) {
  let max = 0
  for (const value of values) if (value > max) max = value
  return { p95: percentile(values, 0.95), max }
}

async function sampleVisibility(fixture, device, sequence, insertStartedAt, beforeIso) {
  const { registry, viewers } = fixture
  const viewer = viewers[device.site]
  const params = new URLSearchParams({
    q: device.id, site: device.site, status: 'normal', limit: '100',
  })
  const deadline = performance.now() + visibilityTimeoutMs
  for (;;) {
    const page = registry.list(viewer, params)
    const visibleAt = performance.now()
    const row = page.items.find(item => item.id === device.id)
    if (row && row.lastReportAt !== null && row.lastReportAt >= beforeIso) {
      assert.equal(page.total, 1)
      assert.equal(page.items.length, 1)
      assert.equal(row.site.id, device.site)
      assert.equal(row.reportState, 'normal')
      const latencyMs = visibleAt - insertStartedAt
      const detail = registry.detail(viewer, device.id)
      assert.equal(detail.device.lastReportAt, row.lastReportAt)
      assert.equal(detail.device.recentReports[0].sequence, sequence)
      assert.equal(detail.device.recentReports[0].receivedAt, row.lastReportAt)
      return latencyMs
    }
    if (performance.now() >= deadline) {
      throw new Error(`Report not visible via viewer list: ${device.id} sequence ${sequence}`)
    }
    await sleep(1)
  }
}

function verifyPhase(fixture, sequences) {
  const { registry, devices, admin, viewers } = fixture
  for (let index = 0; index < devices.length; index++) {
    const device = devices[index]
    const sequence = sequences[index]
    const readiness = registry.reportReadiness(device.fingerprint, {
      id: device.id,
      generation: device.generation,
      localSequence: sequence === 0 ? null : sequence,
    })
    assert.equal(readiness.state, sequence === 0 ? 'initial' : 'current', device.id)
    assert.equal(readiness.hasReport, sequence > 0, device.id)
    assert.equal(readiness.collectionOutage, false, device.id)
  }
  const all = registry.list(admin, new URLSearchParams({ limit: '100' }))
  assert.equal(all.total, deviceCount)
  assert.equal(Object.values(all.counts).reduce((sum, count) => sum + count, 0), deviceCount)
  assert.equal(all.planned, 0)
  assert.equal(all.items.length, 100)
  for (const [site, viewer] of Object.entries(viewers)) {
    const expected = site === siteA ? siteADeviceCount : deviceCount - siteADeviceCount
    const scoped = registry.list(viewer, new URLSearchParams({ limit: '100' }))
    assert.equal(scoped.total, expected)
    assert.equal(Object.values(scoped.counts).reduce((sum, count) => sum + count, 0), expected)
    assert.equal(scoped.items.length, 100)
    assert.ok(scoped.items.every(row => row.site.id === site))
  }
}

async function runPhase(fixture, plan, sequences) {
  const { registry, devices } = fixture
  const { seconds, rate } = plan
  const totalReports = Math.round(seconds * rate)
  const intervalMs = 1000 / rate
  const minStartGapMs = 0.8 * intervalMs
  const phaseStartedAt = performance.now()
  const phaseEndsAt = phaseStartedAt + seconds * 1000
  const reportedDevices = new Set()
  const scheduleLags = []
  const visibility = []
  let accepted = 0
  let previousInsertStartedAt = -Infinity
  const deadlineMessage = () =>
    `Cannot complete ${rate}/s within ${seconds}s: ${accepted}/${totalReports} accepted`
  for (let tick = 0; tick < totalReports; tick++) {
    const dueAt = phaseStartedAt + tick * intervalMs
    const nextStartAt = Math.max(dueAt, previousInsertStartedAt + minStartGapMs)
    const remainingGaps = totalReports - tick - 1
    assert.ok(nextStartAt + remainingGaps * minStartGapMs < phaseEndsAt, deadlineMessage())
    await waitUntil(nextStartAt)
    const index = tick % devices.length
    const device = devices[index]
    const sequence = sequences[index] + 1
    const beforeIso = new Date().toISOString()
    const insertStartedAt = performance.now()
    assert.ok(insertStartedAt + remainingGaps * minStartGapMs < phaseEndsAt, deadlineMessage())
    previousInsertStartedAt = insertStartedAt
    const result = registry.report(device.fingerprint, {
      id: device.id,
      generation: device.generation,
      sequence,
      os: 'linux',
      version: '1.0.0',
    })
    assert.equal(result.accepted, true)
    accepted++
    assert.ok(performance.now() <= phaseEndsAt, deadlineMessage())
    sequences[index] = sequence
    scheduleLags.push(insertStartedAt - dueAt)
    reportedDevices.add(device.id)
    if (tick % rate === 0) {
      visibility.push(await sampleVisibility(fixture, device, sequence, insertStartedAt, beforeIso))
    }
  }
  assert.ok(performance.now() <= phaseEndsAt, deadlineMessage())
  await waitUntil(phaseEndsAt)
  const elapsedMs = performance.now() - phaseStartedAt
  assert.equal(accepted, totalReports)
  assert.equal(reportedDevices.size, Math.min(totalReports, deviceCount))
  assert.equal(visibility.length, seconds)
  const visibilitySummary = summarize(visibility)
  assert.ok(visibilitySummary.p95 <= maxVisibilityP95Ms,
    `Insert-to-visible p95 ${visibilitySummary.p95.toFixed(2)}ms exceeds ${maxVisibilityP95Ms}ms`)
  verifyPhase(fixture, sequences)
  return {
    accepted,
    totalReports,
    sampleCount: visibility.length,
    reportedDevices: reportedDevices.size,
    elapsedMs,
    achievedRate: accepted / (elapsedMs / 1000),
    schedule: summarize(scheduleLags),
    visibility: visibilitySummary,
  }
}

const fixture = createLoadFixture()
try {
  console.log(
    `Local createRegistry + SQLite load (no HTTP/HTTPS): ${deviceCount} registered devices, ${full ? 'full' : 'smoke'}`,
  )
  const sequences = new Array(deviceCount).fill(0)
  for (const plan of plans) {
    const result = await runPhase(fixture, plan, sequences)
    console.log(
      `Requested ${plan.rate}/s for ${plan.seconds}s: ${result.accepted}/${result.totalReports} accepted ` +
      `across ${result.reportedDevices} devices, ` +
      `achieved ${result.achievedRate.toFixed(2)}/s in ${(result.elapsedMs / 1000).toFixed(2)}s, ` +
      `schedule lag p95 ${result.schedule.p95.toFixed(2)}ms max ${result.schedule.max.toFixed(2)}ms, ` +
      `insert->viewer list p95 ${result.visibility.p95.toFixed(2)}ms ` +
      `max ${result.visibility.max.toFixed(2)}ms (${result.sampleCount} samples)`,
    )
  }
  console.log('OK: no report loss; sequences and member-scoped registry reads verified')
} finally {
  fixture.close()
}
