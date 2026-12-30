import assert from 'node:assert/strict'
import test from 'node:test'
import { randomUUID } from 'node:crypto'
import { launchSupportHost } from './registry/support-host-bridge.mjs'
import { hostFixture, host, operator } from './tests/support-host-fixture.mjs'

test('disposer joins the cleaned IPC child on exit', { timeout: 5000 }, async () => {
  const peer = launchSupportHost()
  const stopId = randomUUID()
  const reply = await peer.stop(stopId, 2000)
  const join = peer.close()
  assert.equal(reply?.stopId, stopId)
  assert.equal(peer.live(), false)
  assert.equal(peer.exited(), false)
  assert.equal(peer.close(), join)
  assert.deepEqual(await join, { event: 'exit', code: 0, signal: null })
  assert.equal(peer.exited(), true)
})

test('revocation fences work while the independent recipient cleans its transfer', async t => {
  const fixture = hostFixture(t)
  const { support } = fixture
  fixture.connect('relay')
  fixture.queue('relay', 'input')
  fixture.queue('relay', 'transfer')
  assert.throws(() => support.receiveFrame(host, 'relay', 'transfer'), { code: 'wrong-host-mode' })
  fixture.deliver('relay', 'input')
  fixture.deliver('relay', 'transfer')

  const { id } = support.requestStop(operator, 'relay')
  const settling = support.settleHostStop(operator, host, 'relay', id)
  assert.equal(support.canReconnect(operator, 'relay'), false)
  assert.equal(support.operatorTermination(operator, 'relay').state, 'pending')
  assert.throws(() => support.queueFrame(operator, 'relay', 'transfer'), { code: 'session-stopping' })
  assert.throws(() => support.receiveStop(host, 'relay', id), { code: 'independent-host-required' })
  assert.throws(() => support.confirmStop(operator, 'relay', { stopId: id, receipt: 'fake' }),
    { code: 'independent-host-required' })
  assert.deepEqual(await settling, { id, state: 'terminated', discarded: 3 })
  assert.deepEqual(support.hostChannelActivity(host, 'relay'), {
    input: { open: false, queued: false }, transfer: { open: false, queued: false },
  })
  assert.deepEqual(await support.settleHostStop(operator, host, 'relay', id), { id, state: 'terminated' })
})

test('another session or generation cannot use a pending host stop', async t => {
  const fixture = hostFixture(t)
  const { support } = fixture
  fixture.connect('relay')
  fixture.connect('direct')
  const { id } = support.requestStop(operator, 'relay')
  const { id: other } = support.requestStop(operator, 'direct')
  await assert.rejects(support.settleHostStop(operator, host, 'direct', id), { code: 'not-found' })
  await assert.rejects(support.settleHostStop(operator, { ...host, generation: 2 }, 'relay', id),
    { code: 'not-found' })
  assert.deepEqual(await support.settleHostStop(operator, host, 'relay', id),
    { id, state: 'terminated', discarded: 0 })
  assert.equal(support.operatorTermination(operator, 'direct').state, 'pending')
  assert.deepEqual(await support.settleHostStop(operator, host, 'direct', other),
    { id: other, state: 'terminated', discarded: 0 })
})

test('generation change fences acknowledgement after dispatch', async t => {
  const fixture = hostFixture(t, { persistent: true })
  const { support } = fixture
  fixture.connect('relay')
  fixture.queue('relay', 'transfer')
  fixture.deliver('relay', 'transfer')
  const { id } = support.requestStop(operator, 'relay')
  const settling = support.settleHostStop(operator, host, 'relay', id)
  fixture.advanceGeneration()
  await assert.rejects(settling, { code: 'stale-organization' })
})
