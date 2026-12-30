import assert from 'node:assert/strict'
import test from 'node:test'
import { hostFixture, host, operator } from './tests/support-host-fixture.mjs'

test('late acknowledgement cannot settle a timed-out attempt or substitute for retry evidence', async t => {
  const fixture = hostFixture(t)
  const { support } = fixture
  fixture.connect('relay')
  fixture.queue('relay', 'transfer')
  fixture.deliver('relay', 'transfer')
  const { id } = support.requestStop(operator, 'relay')
  assert.deepEqual(await support.settleHostStop(operator, host, 'relay', id, { timeoutMs: 1 }),
    { id, state: 'unreached' })
  assert.deepEqual(support.operatorTermination(operator, 'relay').cleanup,
    { input: 'pending', transfer: 'pending', grant: 'pending' })
  assert.deepEqual(await support.settleHostStop(operator, host, 'relay', id),
    { id, state: 'terminated', discarded: 0 })
})

test('offline and disconnected attempts stay unreached across reopen and recipient restart', async t => {
  const fixture = hostFixture(t, { persistent: true })
  let { support } = fixture
  fixture.connect('relay')
  fixture.queue('relay', 'transfer')
  fixture.deliver('relay', 'transfer')
  const { id } = support.requestStop(operator, 'relay')
  const settling = support.settleHostStop(operator, host, 'relay', id)
  const closing = fixture.close('relay')
  assert.throws(() => fixture.connect('relay'), { code: 'host-unavailable' })
  await closing
  assert.deepEqual(await settling, { id, state: 'unreached' })

  const legacy = fixture.open({ independentHost: false })
  assert.equal(legacy.canReconnect(operator, 'relay'), false)
  assert.throws(() => legacy.receiveStop(host, 'relay', id), { code: 'independent-host-required' })
  support = fixture.open()
  assert.deepEqual(await support.settleHostStop(operator, host, 'relay', id), { id, state: 'unreached' })
  assert.deepEqual(support.operatorTermination(operator, 'relay').cleanup,
    { input: 'pending', transfer: 'pending', grant: 'pending' })

  fixture.connect('relay')
  assert.deepEqual(await support.settleHostStop(operator, host, 'relay', id),
    { id, state: 'terminated', discarded: 0 })
  assert.equal(fixture.open().operatorTermination(operator, 'relay').state, 'terminated')
})
