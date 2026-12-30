import assert from 'node:assert/strict'
import test from 'node:test'
import { recover } from './report-catchup-rates.mjs'
import { createLedger } from './report-catchup-receipts.mjs'
import { createAuditQueues } from './report-catchup-audit.mjs'

for (const delay of [50, 51]) {
  test(`final normal write completes ${delay} ms after its due time`, async () => {
    const devices = [{ id: 'pc-0001', generation: 1, fingerprint: 'a'.repeat(64) }]
    const ledger = createLedger(devices, 1)
    const profile = { full: true, backlogRate: 200, auditRate: 200, normalRate: 20, deadlineMs: 1000 }
    let ms = 0
    const clock = { now: () => ms, sleep(amount) { ms += amount } }
    const registry = {
      report(_, body) {
        if (body.sequence > 1) ms += delay
        return { accepted: true }
      },
      deviceAudit(_, body) {
        ms += 45
        return { accepted: 1, duplicate: 0, next: 2, head: body.records[0].hash }
      },
    }
    const run = recover({ registry }, ledger, createAuditQueues(devices, 1), profile, false, clock)
    if (delay > 50) return assert.rejects(run, /maxLatenessMs=51/)
    const result = await run
    assert.equal(result.maxLatenessMs, result.latenessLimitMs)
    assert.equal(result.maxLatenessMs, 50)
  })
}

for (const outage of [false, true]) {
  test(`stalled audit cannot credit late normal completions (outage=${outage})`, async () => {
    const devices = [{ id: 'pc-0001', generation: 1, fingerprint: 'a'.repeat(64) }]
    const ledger = createLedger(devices, 1)
    const profile = { full: true, backlogRate: 200, auditRate: 200, normalRate: 20, deadlineMs: 1000 }
    let ms = 0
    const clock = { now: () => ms, sleep(delay) { ms += delay } }
    const registry = {
      report(_, body) {
        assert.ok(body.sequence <= 4, 'normal replay extended its own schedule')
        if (body.sequence > 1) ms += 60
        return { accepted: true }
      },
      deviceAudit(_, body) {
        ms += 145
        return { accepted: 1, duplicate: 0, next: 2, head: body.records[0].hash }
      },
    }
    await assert.rejects(recover({ registry }, ledger, createAuditQueues(devices, 1), profile, outage, clock),
      outage ? /maxLatenessMs=165 exceeds 50 ms at 270 ms/ : /maxLatenessMs=180 exceeds 50 ms at 330 ms/)
    assert.equal(ledger.normalAccepted, outage ? 2 : 3)
    assert.equal(ms, outage ? 270 : 330)
  })
}
