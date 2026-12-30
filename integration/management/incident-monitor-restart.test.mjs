import assert from 'node:assert/strict'
import test from 'node:test'
import { assertWebhook } from './tests/incident-webhook.mjs'
import { monitorFixture, origin } from './tests/incident-monitor-fixture.mjs'

test('sampling the same heartbeat cannot extend recovery across a stale gap', async t => {
  const f = await monitorFixture(t)
  f.pulse()
  f.at(15_000)
  assert.equal((await f.sample()).worker.health, 'healthy')
  f.at(15_001)
  const { worker: { id, health } } = await f.sample()
  assert.equal(health, 'down')
  const resolve = () => f.workflow.resolveIncident('operator', id)
  f.at(15_002)
  f.pulse()
  await f.sample()
  f.at(30_002)
  assert.equal((await f.sample()).worker.health, 'healthy')
  assert.throws(resolve, { message: 'incident-unrecovered' })
  f.at(45_002)
  f.pulse()
  await f.sample()
  assert.throws(resolve, { message: 'incident-unrecovered' })
  f.at(60_002)
  f.pulse()
  await f.sample()
  assert.equal(resolve().state, 'resolved')
})

test('returning to a generation cannot reuse its earlier recovery evidence', async t => {
  const f = await monitorFixture(t)
  f.pulse()
  f.at(15_001)
  const { worker: { id } } = await f.sample()
  f.at(15_002)
  f.pulse()
  await f.sample()
  f.monitor.setGeneration(1)
  f.monitor.setGeneration(0)
  f.at(15_003)
  assert.equal((await f.sample()).worker.health, 'unknown')
  f.at(15_004)
  f.pulse()
  await f.sample()
  assert.throws(() => f.workflow.resolveIncident('operator', id), { message: 'incident-unrecovered' })
})

test('both heartbeat reports must still be fresh at resolution', async t => {
  const f = await monitorFixture(t)
  f.pulse()
  f.at(15_001)
  const { worker: { id } } = await f.sample()
  for (const at of [15_002, 15_003]) {
    f.at(at)
    f.pulse()
    await f.sample()
  }
  f.at(30_003)
  assert.throws(() => f.workflow.resolveIncident('operator', id), { message: 'incident-unrecovered' })
  f.pulse()
  await f.sample()
  assert.equal(f.workflow.resolveIncident('operator', id).state, 'resolved')
})

for (const change of ['expired', 'replacement', 'fresh']) {
  test(`resolution rechecks heartbeat after final grant lookup: ${change}`, async t => {
    const f = await monitorFixture(t)
    f.pulse()
    f.at(15_001)
    const { worker: { id } } = await f.sample()
    for (const at of [15_002, 15_003]) {
      f.at(at)
      f.pulse()
      await f.sample()
    }
    f.at(30_002)
    const lookup = f.grants.get.bind(f.grants)
    let calls = 0
    f.grants.get = ref => {
      if (++calls === 2) {
        if (change === 'expired') f.at(30_003)
        if (change === 'replacement') f.monitor.setGeneration(1)
      }
      return lookup(ref)
    }
    const resolve = () => f.workflow.resolveIncident('operator', id)
    if (change === 'fresh') assert.equal(resolve().state, 'resolved')
    else {
      assert.throws(resolve, { message: 'incident-unrecovered' })
      assert.equal(calls, 2)
      assert.equal(f.read(id).state, 'open')
    }
  })
}

for (const primaryStatus of [204, 503]) {
  test(`local monitor restart and recovery with primary HTTP ${primaryStatus}`, {
    timeout: 10_000,
  }, async t => {
    const f = await monitorFixture(t, { primaryStatus })
    f.monitor.setGeneration(2)
    f.monitor.setApiHealthy(false)
    const { api: { id } } = await f.sample()
    await f.tick()
    const primary = f.read(id)
    assert.equal(primary.attempts[0].status, primaryStatus === 204 ? 'delivered' : 'failed')
    assert.equal(primary.attempts[0].at - primary.openedAt, 0)
    assertWebhook(f.received[0], primary, primary.attempts[0])

    await f.restart(1)
    f.at(60_000)
    assert.equal(await f.sample(), null)
    await f.tick()
    assert.equal(f.received.length, 1)
    f.monitor.setGeneration(3)
    f.at(59_999)
    f.monitor.setApiHealthy(false)
    f.monitor.setCollection(false)
    assert.deepEqual((await f.sample()).api, { id, health: 'unknown' })
    await f.tick()
    assert.equal(f.received.length, 1)
    f.at(59_998)
    assert.equal(await f.sample(), null)

    f.at(60_000)
    f.monitor.setCollection(true)
    assert.deepEqual((await f.sample()).api, { id, health: 'down' })
    await Promise.all([f.tick(), f.tick()])
    const escalated = f.read(id)
    const [fallback] = escalated.attempts.filter(attempt => attempt.route === 'fallback')
    assert.equal(fallback.at, origin + 60_000)
    assert.equal(fallback.status, 'delivered')
    assert.equal(f.received.filter(item => item.route === 'fallback').length, 1)
    assertWebhook(f.received.find(item => item.route === 'fallback'), escalated, fallback)

    f.at(60_001)
    const acknowledged = f.workflow.acknowledge('operator', id)
    assert.equal(acknowledged.state, 'acknowledged')
    assert.equal(origin + 60_001 - acknowledged.openedAt, 60_001)
    f.monitor.setApiHealthy(true)
    await f.sample()
    const resolve = () => f.workflow.resolveIncident('operator', id)
    assert.throws(resolve, { message: 'incident-unrecovered' })
    f.at(60_002)
    f.monitor.setApiHealthy(false)
    await f.sample()
    f.at(60_003)
    f.monitor.setApiHealthy(true)
    await f.sample()
    assert.throws(resolve, { message: 'incident-unrecovered' })

    await f.restart(4)
    assert.throws(resolve, { message: 'incident-unrecovered' })
    f.at(60_004)
    await f.sample()
    assert.throws(resolve, { message: 'incident-unrecovered' })
    f.at(60_005)
    await f.sample()
    const recovered = resolve()
    assert.equal(recovered.state, 'resolved')
    assert.equal(origin + 60_005 - recovered.openedAt, 60_005)
    assert.equal(f.read(id).openedAt, origin)
    assert.ok(f.read(id).attempts.some(attempt => attempt.at === origin + 60_000))

    f.at(60_006)
    f.monitor.setApiHealthy(false)
    const { api } = await f.sample()
    assert.notEqual(api.id, id)
    assert.equal(f.read(id).state, 'resolved')
    assert.equal(f.read(api.id).state, 'open')
  })
}

test('recovery needs two distinct current-generation heartbeat reports', {
  timeout: 10_000,
}, async t => {
  const f = await monitorFixture(t)
  f.pulse()
  await f.sample()
  f.at(15_001)
  f.pulse(['worker'])
  const { worker: { id } } = await f.sample()
  f.at(15_002)
  f.pulse()
  await f.sample()
  f.at(15_003)
  await f.sample()
  const resolve = () => f.workflow.resolveIncident('operator', id)
  assert.throws(resolve, { message: 'incident-unrecovered' })
  f.pulse()
  f.at(15_004)
  await f.sample()
  assert.equal(resolve().state, 'resolved')
})
