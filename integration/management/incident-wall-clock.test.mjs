import assert from 'node:assert/strict'
import { performance } from 'node:perf_hooks'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { setTimeout as pause } from 'node:timers/promises'
import { heartbeatSources, monitorSources, observationMaxAge } from './registry/incident-monitor.mjs'
import { failedPrimary, incidentLocalDrill, scope } from './tests/incident-local-drill.mjs'

const limit = 300_000
const fallbackDelay = 60_000

function checkRecovery(row, kind, before, after) {
  assert.equal(row.state, 'resolved')
  assert.deepEqual(Object.keys(row.recovery).sort(), ['checkedAt', 'kind'])
  assert.equal(row.recovery.kind, kind)
  assert.ok(Number.isSafeInteger(row.recovery.checkedAt))
  assert.ok(row.recovery.checkedAt >= before && row.recovery.checkedAt <= after)
}

test('authorized reads expose only persisted recovery kind and check time', { timeout: 10_000 }, async t => {
  const fixture = await incidentLocalDrill(t, {
    readRecovery({ source, deviceId, at }) {
      if (source) return { ...scope, source, recovered: true }
      const time = new Date(at).toISOString()
      return {
        ...scope, deviceId, collection: 'available', state: 'resolved', resolved: true,
        healthyStreak: 2, latest: { at: time, generation: 0, healthy: true },
        cause: { at: time, source: 'indicator', generation: 0, recovered: true },
      }
    },
  })
  const { monitor } = fixture
  monitor.setApiHealthy(false)
  const { api } = await fixture.sample()
  const cases = [
    [fixture.read(api.id), 'monitor-streak'],
    [fixture.open('confirmed', 'database'), 'confirmed'],
    [fixture.open('device', 'device', 'drill-device'), 'device-streak'],
  ]
  monitor.setApiHealthy(true)
  for (let i = 0; i < 2; i++) {
    await pause(10)
    assert.equal((await fixture.sample()).api.health, 'healthy')
  }
  const resolved = cases.map(([opened, kind]) => {
    assert.equal(Object.hasOwn(opened, 'recovery'), false)
    const before = Date.now()
    const terminal = fixture.resolve(opened.id)
    const after = Date.now()
    assert.deepEqual(terminal, { ...opened, state: 'resolved' })
    const row = fixture.read(opened.id)
    checkRecovery(row, kind, before, after)
    const { recovery, ...existing } = row
    assert.deepEqual(existing, terminal)
    return { row, terminal }
  })

  // Insert a resolved row with only the pre-proof schema fields.
  const db = new DatabaseSync(fixture.path)
  try {
    db.prepare(`
      INSERT INTO workflow_incidents (organization, site, id, source, openedAt, state)
      VALUES (?, ?, 'legacy', 'api', ?, 'resolved')
    `).run(scope.organization, scope.site, Date.now())
  } finally {
    db.close()
  }
  fixture.reopen()
  for (const { row, terminal } of resolved) {
    assert.deepEqual(fixture.read(row.id), row)
    assert.deepEqual(fixture.resolve(row.id), terminal)
    assert.throws(() => fixture.readWithoutGrant(row.id), { message: 'incident-forbidden' })
  }
  const legacy = fixture.read('legacy')
  assert.equal(legacy.state, 'resolved')
  assert.equal(Object.hasOwn(legacy, 'recovery'), false)
})

test('five monitored outages reach primary and fallback within five real minutes', {
  skip: process.env.RETE_INCIDENT_WALL_CLOCK !== '1',
  timeout: limit + 5_000,
}, async t => {
  const start = performance.now()
  const remaining = () => limit - (performance.now() - start)
  const signal = AbortSignal.any([t.signal, AbortSignal.timeout(limit)])
  const checkDeadline = () => {
    assert.ok(remaining() > 0, 'five-minute drill budget exhausted')
    signal.throwIfAborted()
  }
  const fixture = await incidentLocalDrill(t, { webhooks: true })
  const { monitor, arrivals } = fixture
  const pulse = source => monitor.heartbeat(source, Date.now())
  heartbeatSources.forEach(pulse)
  const baseline = await fixture.sample()
  for (const source of monitorSources) {
    assert.deepEqual(baseline[source], { health: 'healthy', id: null })
  }

  const outages = new Map()
  function fail(source, trigger) {
    outages.set(source, performance.now())
    trigger()
  }
  fail('api', () => monitor.setApiHealthy(false))
  fail('database', () => monitor.disconnectDatabase())
  // Stop renewing each heartbeat separately. The monitor must observe natural expiry.
  const stops = new Map(heartbeatSources.map((source, index) => [source, index * 500]))
  const stopStart = performance.now()
  const detections = new Map()
  const done = new Set()

  while (done.size < monitorSources.length) {
    checkDeadline()
    for (const [source, delay] of stops) {
      pulse(source)
      if (performance.now() - stopStart >= delay) {
        fail(source, () => stops.delete(source))
      }
    }
    const observed = await fixture.sample()
    const sampledAt = performance.now()
    for (const source of monitorSources) {
      if (observed?.[source].health !== 'down') continue
      const { id } = observed[source]
      assert.ok(id)
      assert.ok(outages.has(source), `${source} went down before injection`)
      if (!detections.has(source)) detections.set(source, { id, at: sampledAt })
      assert.equal(id, detections.get(source).id)
    }

    checkDeadline()
    await fixture.tick()
    checkDeadline()
    for (const [source, { id, at }] of detections) {
      if (done.has(source)) continue
      const row = fixture.read(id)
      assert.equal(row.state, 'open')
      assert.equal(row.source, source)
      assert.equal(Object.hasOwn(row, 'recovery'), false)
      const fallback = row.attempts.find(item => item.route === 'fallback')
      if (!fallback) continue
      const primary = row.attempts.filter(item => item.route === 'primary')
      const primaryFailed = failedPrimary(source)
      assert.ok(primary.length >= 1 && primary.length <= (primaryFailed ? 2 : 1))
      assert.ok(primary.every(item => item.status === (primaryFailed ? 'failed' : 'delivered')))
      assert.equal(fallback.status, 'delivered')
      assert.ok(fallback.at - row.openedAt >= fallbackDelay)
      const records = arrivals.filter(item => item.event.id === id)
      assert.equal(records.length, row.attempts.length)
      assert.equal(records[0].route, 'primary')
      assert.equal(records.filter(record => record.route === 'fallback').length, 1)
      const began = outages.get(source)
      const detectionMs = at - began
      assert.ok(detectionMs >= 0 && detectionMs <= limit)
      if (heartbeatSources.includes(source)) {
        assert.ok(detectionMs >= observationMaxAge - 100, `${source} expired early`)
      }
      for (const [index, receipt] of records.entries()) {
        const { route, attempt } = row.attempts[index]
        assert.equal(receipt.route, route)
        assert.equal(receipt.contentType, 'application/json')
        assert.deepEqual(receipt.event, { id, source, route, attempt })
        assert.equal(receipt.status, route === 'primary' && failedPrimary(source) ? 503 : 204)
        assert.ok(receipt.at >= at && receipt.at - began <= limit)
      }
      t.diagnostic(JSON.stringify({
        source, detectionMs,
        receipts: records.map(({ route, at, status }, index) => ({
          route, arrivalMs: at - began, httpStatus: status, ...row.attempts[index],
        })),
      }))
      done.add(source)
    }
    if (done.size < monitorSources.length) await pause(250, undefined, { signal })
  }
  assert.equal(arrivals.length, [...detections.values()]
    .reduce((total, { id }) => total + fixture.read(id).attempts.length, 0))
  checkDeadline()
})
