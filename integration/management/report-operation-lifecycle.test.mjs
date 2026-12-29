import assert from 'node:assert/strict'
import test from 'node:test'
import { at, device, idle, operationFixture } from './report-operation-evidence.mjs'

test('only unstarted leases can exhaust the three-attempt budget across reopen', t => {
  const f = operationFixture(t)
  const { operationId } = f.watch()
  const offers = []
  for (const attempt of [1, 2, 3]) {
    const offset = (attempt - 1) * 60_000
    f.time(offset)
    const offer = f.claim(1)
    assert.deepEqual(offer.reply, { state: 'leased', operationId, attempt, expiresAt: at(offset + 60_000) })
    offers.push(offer)
    f.reopen()
    assert.deepEqual(f.lease(offer.request), offer.reply)
    for (const old of offers.slice(0, -1)) {
      assert.deepEqual(f.lease(old.start), idle)
      assert.deepEqual(f.lease(old.request), idle)
    }
  }
  f.time(180_000)
  assert.deepEqual(f.claim(1).reply, idle)
  f.reopen()
  assert.deepEqual(f.view().attempts.map(({ attempt, state, startedAt }) => [attempt, state, startedAt]),
    [[1, 'expired', null], [2, 'expired', null], [3, 'expired', null]])
  assert.deepEqual(f.lease(offers[2].start), idle)
  assert.deepEqual(f.claim(2).reply, idle)
})

test('cancel after start preserves checking across backup restore and a later report ACK', t => {
  const f = operationFixture(t)
  const { operationId } = f.watch()
  const { request, start } = f.claim(2)
  f.time(1000)
  assert.equal(f.lease(start).state, 'started')
  assert.deepEqual(f.lease(start), idle)
  f.time(2000)
  assert.equal(f.cancel(operationId).state, 'cancelled')
  f.snapshot()
  // Overwrite the live state after taking the backup so restore actually rolls it back.
  f.time(3000)
  assert.deepEqual(f.report(2), { accepted: true })
  f.restore()
  assert.equal(f.readiness(2).state, 'ahead')
  const { watch, attempts } = f.view()
  assert.equal(watch.state, 'cancelled')
  assert.deepEqual(attempts, [{
    attempt: 1, state: 'checking', sequence: 2, claimedAt: at(0), startedAt: at(1000), expiresAt: at(60_000),
  }])
  f.time(4000)
  for (const body of [request, start]) assert.deepEqual(f.lease(body), idle)
  assert.deepEqual(f.claim(3).reply, idle)
  assert.deepEqual(f.report(2), { accepted: true })
  assert.equal(f.readiness(2).state, 'current')
  for (const sequence of [1, 2]) {
    assert.throws(() => f.report(sequence), { status: 409, code: 'invalid-sequence' })
  }
  assert.deepEqual(f.view().watch, watch)
  assert.deepEqual(f.view().attempts, attempts)

  const replacement = { ...device, generation: 2, fingerprint: 'b'.repeat(64) }
  f.reopen({ devices: [replacement] })
  assert.throws(() => f.lease(start), { status: 403, code: 'forbidden' })
  assert.throws(() => f.lease({ ...start, generation: 2 }), { status: 403, code: 'forbidden' })
  assert.throws(() => f.report(3), { status: 403, code: 'forbidden' })
  assert.deepEqual(f.report(1, { generation: 2 }, replacement.fingerprint), { accepted: true })
  assert.equal(f.view().generation, 2)
  assert.equal(f.view().watch, null)
  assert.deepEqual(f.view().attempts, [])
})

test('a report ACK after a started lease expires does not resolve its attempt', t => {
  const f = operationFixture(t)
  const { operationId } = f.watch()
  const { start } = f.claim(1)
  assert.equal(f.lease(start).state, 'started')
  f.reopen()
  f.time(60_000)
  const before = f.view()
  assert.equal(before.watch.state, 'waiting')
  assert.equal(before.attempts[0].state, 'checking')
  assert.deepEqual(f.claim(2).reply, idle)
  assert.deepEqual(f.lease(start), idle)
  f.time(61_000)
  assert.deepEqual(f.report(1), { accepted: true })
  f.reopen()
  const after = f.view()
  assert.equal(after.watch.operationId, operationId)
  assert.equal(after.watch.state, 'received')
  assert.equal(after.watch.sequence, 1)
  assert.deepEqual(after.attempts, before.attempts)
})

test('management collection and relay evidence stay distinct and report data is minimized', t => {
  const f = operationFixture(t)
  f.reopen({ collectionOutages: [{ site: device.site, lastConfirmedAt: null }] })
  assert.deepEqual(f.readiness(null), { state: 'initial', hasReport: false, collectionOutage: true })
  assert.deepEqual(f.relay(), [])
  f.reopen({})
  const { operationId } = f.watch()
  const { start } = f.claim(1)
  assert.equal(f.lease(start).state, 'started')
  const marker = 'synthetic-material-must-not-escape'
  for (const field of ['privateKey', 'pairing', 'content']) {
    assert.throws(() => f.report(1, { [field]: marker }), error => {
      assert.equal(error.status, 400)
      assert.equal(error.code, 'invalid-report')
      assert.doesNotMatch(error.stack, /synthetic-material-must-not-escape/)
      return true
    })
  }
  assert.deepEqual(f.detail().recentReports, [])
  assert.equal(f.view().attempts[0].state, 'started')
  assert.deepEqual(f.relay(), [])
  f.time(1000)
  assert.deepEqual(f.report(1, { relayObservation: { pool: 7, status: 'failed' } }), { accepted: true })
  assert.deepEqual(f.readiness(1), { state: 'current', hasReport: true, collectionOutage: false })
  assert.deepEqual(f.relay(), [{ pool: 7, affected: 1, lastAt: at(1000) }])
  const { watch, attempts } = f.view()
  assert.equal(watch.operationId, operationId)
  assert.equal(attempts[0].state, 'received')
  const history = [{ sequence: 1, receivedAt: at(1000), os: 'linux', version: '1.0.0' }]
  assert.deepEqual(f.detail().recentReports, history)

  f.reopen({ collectionOutages: [{ site: device.site, lastConfirmedAt: at(1000) }] })
  assert.deepEqual(f.readiness(1), { state: 'current', hasReport: true, collectionOutage: true })
  assert.deepEqual(f.relay(), [{ pool: 7, affected: 1, lastAt: at(1000) }])
  assert.deepEqual(f.detail().recentReports, history)
})
