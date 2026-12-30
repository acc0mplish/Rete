import assert from 'node:assert/strict'
import { fork } from 'node:child_process'
import { once } from 'node:events'
import test from 'node:test'
import { hostFixture, host, operator } from './tests/support-host-fixture.mjs'

async function contend(path, id) {
  const child = fork(new URL('./tests/support-host-contender.mjs', import.meta.url), [], {
    execArgv: [], env: {}, stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
  })
  let reply
  child.once('message', message => { reply = message })
  const exit = once(child, 'exit')
  child.send({ path, id })
  assert.deepEqual(await exit, [0, null])
  assert.ok(reply)
  return reply
}

for (const release of [false, true]) {
  test(`shared SQLite excludes an empty peer until real cleanup (release=${release})`, { timeout: 15000 }, async t => {
    const fixture = hostFixture(t, { persistent: true })
    const { support, path } = fixture
    fixture.connect('relay')
    for (const kind of ['input', 'transfer']) {
      fixture.queue('relay', kind)
      fixture.deliver('relay', kind)
    }
    const { id } = support.requestStop(operator, 'relay')
    assert.deepEqual(await contend(path, id), {
      denied: 'host-unavailable', result: { id, state: 'unreached' },
    })
    assert.deepEqual(support.operatorTermination(operator, 'relay').cleanup, {
      input: 'pending', transfer: 'pending', grant: 'pending',
    })
    assert.equal(support.canReconnect(operator, 'relay'), false)
    if (release) {
      await fixture.close('relay')
      assert.deepEqual(await contend(path, id), {
        denied: null, result: { id, state: 'terminated', discarded: 0 },
      })
    } else {
      assert.deepEqual(await support.settleHostStop(operator, host, 'relay', id),
        { id, state: 'terminated', discarded: 3 })
    }
    assert.equal(fixture.open().operatorTermination(operator, 'relay').state, 'terminated')
  })
}
