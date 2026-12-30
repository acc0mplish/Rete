import assert from 'node:assert/strict'
import test from 'node:test'
import { assertWebhook } from './tests/incident-webhook.mjs'
import { monitorFixture, origin } from './tests/incident-monitor-fixture.mjs'

test('future heartbeats cannot fence out later valid observations or count toward recovery', async t => {
  const f = await monitorFixture(t)
  const beat = time => f.monitor.heartbeat('worker', time)
  const sample = async time => {
    f.at(time - origin)
    return (await f.sample()).worker
  }
  beat(Number.MAX_SAFE_INTEGER)
  f.monitor.heartbeat('collector', Number.MAX_SAFE_INTEGER)
  assert.deepEqual(await sample(20_000), { health: 'unknown', id: null })
  beat(1)
  f.monitor.heartbeat('collector', 20_001)
  f.at(20_001 - origin)
  const { worker, collector } = await f.sample()
  assert.equal(collector.health, 'healthy')
  assert.equal(worker.health, 'down')
  const resolve = () => f.workflow.resolveIncident('operator', worker.id)
  const unrecovered = () => assert.throws(resolve, { message: 'incident-unrecovered' })
  beat(20_002)
  assert.equal((await sample(20_002)).health, 'healthy')
  beat(Number.MAX_SAFE_INTEGER)
  assert.equal((await sample(20_003)).health, 'unknown')
  beat(20_001)
  assert.equal((await sample(20_004)).health, 'unknown')
  beat(Number.MAX_SAFE_INTEGER)
  beat(20_005)
  assert.equal((await sample(20_005)).health, 'healthy')
  unrecovered()
  assert.equal((await sample(20_006)).health, 'healthy')
  unrecovered()
  beat(20_007)
  beat(20_006)
  beat(Number.MAX_SAFE_INTEGER)
  assert.equal((await sample(20_007)).health, 'healthy')
  assert.equal(resolve().state, 'resolved')
  beat(20_008)
  f.monitor.setGeneration(1)
  assert.deepEqual(await sample(20_008), { health: 'unknown', id: null })
  beat(20_009)
  assert.equal((await sample(20_009)).health, 'healthy')
})

test('unknown generations cannot seed or displace current heartbeat evidence', async t => {
  const f = await monitorFixture(t)
  f.monitor.setGeneration(2)
  f.monitor.heartbeat('worker', 1000, 3)
  f.monitor.heartbeat('worker', 2000, 2)
  f.monitor.heartbeat('collector', origin, 3)
  f.monitor.heartbeat('relay', origin, 1)
  const first = await f.sample()
  assert.equal(first.worker.health, 'down')
  assert.equal(f.read(first.worker.id).source, 'worker')
  assert.equal(first.collector.health, 'unknown')
  assert.equal(first.relay.health, 'unknown')
  f.monitor.setGeneration(3)
  f.at(1)
  const next = await f.sample()
  assert.deepEqual(next.worker, { id: first.worker.id, health: 'unknown' })
  assert.equal(next.collector.health, 'unknown')
})

test('version changes during sampling cannot commit obsolete failures', async t => {
  const f = await monitorFixture(t)
  f.monitor.setApiHealthy(false)
  const pending = f.sample()
  f.monitor.setCollection(false)
  f.monitor.setCollection(true)
  await assert.rejects(pending, { message: 'incident-unavailable' })
  f.monitor.setApiHealthy(true)
  assert.deepEqual((await f.sample()).api, { health: 'healthy', id: null })
})

test('reentrant grant lookup invalidates dispatch and resolution before mutation', async t => {
  const f = await monitorFixture(t)
  f.monitor.setApiHealthy(false)
  const { api: { id } } = await f.sample()
  const lookup = f.grants.get.bind(f.grants)
  function invalidateOnLookup(remaining) {
    f.grants.get = ref => {
      if (--remaining === 0) {
        f.monitor.setGeneration(1)
        f.monitor.setGeneration(0)
      }
      return lookup(ref)
    }
  }
  invalidateOnLookup(3)
  await f.tick()
  assert.deepEqual(f.read(id).attempts, [])
  f.monitor.setApiHealthy(true)
  f.at(1)
  await f.sample()
  f.at(2)
  await f.sample()
  invalidateOnLookup(2)
  assert.throws(() => f.workflow.resolveIncident('operator', id), { message: 'incident-unrecovered' })
  assert.equal(f.read(id).state, 'open')
})

test('local health fixture observes API, SQLite and three independent heartbeat sources', {
  timeout: 10_000,
}, async t => {
  const f = await monitorFixture(t)
  f.pulse()
  const baseline = await f.sample()
  assert.deepEqual(Object.values(baseline), Array(5).fill({ health: 'healthy', id: null }))

  f.at(15_001)
  f.monitor.setCollection(false)
  f.monitor.setApiHealthy(false)
  f.monitor.disconnectDatabase()
  const unavailable = await f.sample()
  assert.deepEqual(Object.values(unavailable), Array(5).fill({ health: 'unknown', id: null }))
  await f.tick()
  assert.equal(f.received.length, 0)

  f.at(15_002)
  f.monitor.setCollection(true)
  f.pulse(['worker'])
  const workerOnly = await f.sample()
  assert.equal(workerOnly.worker.health, 'down')
  assert.deepEqual(workerOnly.collector, { health: 'healthy', id: null })
  assert.deepEqual(workerOnly.relay, { health: 'healthy', id: null })
  assert.equal(workerOnly.api.health, 'down')
  assert.equal(workerOnly.database.health, 'down')

  f.at(30_003)
  f.pulse(['collector', 'relay'])
  const all = await f.sample()
  assert.equal(all.collector.health, 'down')
  assert.equal(all.relay.health, 'down')
  await f.tick()
  assert.equal(f.received.length, 5)
  for (const [source, { id }] of Object.entries(all)) {
    const incident = f.read(id)
    assert.equal(incident.source, source)
    const [attempt] = incident.attempts
    assert.equal(attempt.route, 'primary')
    assert.equal(attempt.status, 'delivered')
    assert.ok(attempt.at >= incident.openedAt && attempt.at - incident.openedAt <= 300_000)
    const received = f.received.find(item => JSON.parse(item.body).id === id)
    assertWebhook(received, incident, attempt)
  }

  f.monitor.reconnectDatabase()
  f.at(30_004)
  assert.deepEqual((await f.sample()).database, { health: 'healthy', id: all.database.id })
  assert.throws(() => f.workflow.resolveIncident('operator', all.database.id), {
    message: 'incident-unrecovered',
  })
  f.at(30_005)
  await f.sample()
  assert.equal(f.workflow.resolveIncident('operator', all.database.id).state, 'resolved')
})

test('local health sampling rechecks operator login, role, organization and site', {
  timeout: 10_000,
}, async t => {
  const f = await monitorFixture(t)
  f.monitor.setApiHealthy(false)
  for (const ref of ['south', 'other', 'viewer']) {
    await assert.rejects(f.sample(ref), { message: 'incident-forbidden' })
  }
  const outstanding = f.sample()
  f.grants.get('operator').login = 'replacement'
  await assert.rejects(outstanding, { message: 'incident-forbidden' })
  const { api } = await f.sample()
  await f.tick()
  assert.equal(f.received.length, 1)
  for (const ref of ['south', 'other', 'viewer']) {
    assert.throws(() => f.workflow.read(ref, api.id), { message: 'incident-forbidden' })
    assert.throws(() => f.workflow.acknowledge(ref, api.id), { message: 'incident-forbidden' })
    assert.throws(() => f.workflow.resolveIncident(ref, api.id), { message: 'incident-forbidden' })
  }
  assert.equal(f.read(api.id).openedAt, origin)
})
