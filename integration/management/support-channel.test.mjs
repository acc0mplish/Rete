import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { channelFixture, host, labels, operator } from './tests/support-channel-fixture.mjs'

for (const transport of labels) {
  test(`${transport} local delivery binds owner, host, session, operation, and approved parameters`, t => {
    const db = new DatabaseSync(':memory:')
    t.after(() => db.close())
    const fixture = channelFixture(db)
    const { store, approval } = fixture
    const alternate = labels.find(label => label !== transport)
    const input = approval(transport, 'input', 'approve')
    assert.throws(() => store.openChannel({ ...operator, id: 'other' }, transport, 'input', input),
      { code: 'not-found' })
    assert.throws(() => store.openChannel(operator, alternate, 'input', input), { code: 'not-found' })
    assert.throws(() => store.openChannel(operator, transport, 'transfer', input), { code: 'not-found' })
    assert.throws(() => store.openChannel(operator, transport, 'input', approval(transport, 'input')),
      { code: 'consent-pending' })
    assert.throws(() => store.openChannel(operator, transport, 'input', approval(transport, 'input', 'deny')),
      { code: 'host-denied' })
    const changed = approval(transport, 'input', 'approve', { changed: true })
    assert.throws(() => store.openChannel(operator, transport, 'input', changed), { code: 'not-found' })

    store.openChannel(operator, transport, 'input', input)
    store.openChannel(operator, transport, 'transfer', approval(transport, 'transfer', 'approve'))
    assert.equal(store.receiveFrame(host, transport, 'input'), null)
    for (const kind of ['input', 'transfer']) store.queueFrame(operator, transport, kind)
    assert.throws(() => store.queueFrame(operator, transport, 'input'), { code: 'frame-pending' })
    assert.throws(() => store.receiveFrame({ ...host, id: 'other' }, transport, 'input'),
      { code: 'not-found' })
    assert.deepEqual(store.receiveFrame(host, transport, 'input'), Uint8Array.of(1, 0))
    assert.deepEqual(store.receiveFrame(host, transport, 'transfer'), Uint8Array.of(82, 101, 116, 101))
    assert.equal(store.receiveFrame(host, transport, 'transfer'), null)
    store.receiveStop(host, transport, fixture.stop(transport))
  })

  test(`${transport} delivery timeout discards the frame and requires a fresh approval`, t => {
    const db = new DatabaseSync(':memory:')
    t.after(() => db.close())
    const { store, time, approval } = channelFixture(db)
    const proof = approval(transport, 'transfer', 'approve')
    store.openChannel(operator, transport, 'transfer', proof)
    store.queueFrame(operator, transport, 'transfer')
    time.elapsed = 1000
    assert.throws(() => store.receiveFrame(host, transport, 'transfer'), { code: 'delivery-timeout' })
    assert.throws(() => store.receiveFrame(host, transport, 'transfer'), { code: 'channel-closed' })
    assert.throws(() => store.openChannel(operator, transport, 'transfer', proof), { code: 'consent-consumed' })
    store.openChannel(operator, transport, 'transfer', approval(transport, 'transfer', 'approve'))
    assert.equal(store.receiveFrame(host, transport, 'transfer'), null)
    store.queueFrame(operator, transport, 'transfer')
    assert.deepEqual(store.receiveFrame(host, transport, 'transfer'), Uint8Array.of(82, 101, 116, 101))
    store.queueFrame(operator, transport, 'transfer')
    time.elapsed += 60_000
    assert.throws(() => store.receiveFrame(host, transport, 'transfer'), { code: 'consent-expired' })
  })
}
