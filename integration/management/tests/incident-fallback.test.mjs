import assert from 'node:assert/strict'
import test from 'node:test'
import { assertWebhook, incidentFixture } from './incident-webhook.mjs'

const sources = ['api', 'database', 'worker', 'collector', 'relay']

for (const source of sources) {
  test(`${source} without acknowledgement reaches the separate fallback receiver after 60 seconds`, {
    timeout: 10_000,
  }, async t => {
    const fixture = await incidentFixture(t)
    const { received, initialTime } = fixture
    const id = `synthetic-${source}`

    fixture.open(id, source)
    await fixture.tick()
    const primary = fixture.read(id)
    assert.equal(primary.id, id)
    assert.equal(primary.source, source)
    assert.equal(primary.state, 'open')
    assert.deepEqual(primary.attempts, [
      {
        route: 'primary',
        attempt: primary.attempts[0]?.attempt,
        at: initialTime,
        status: 'delivered',
      },
    ])
    assert.equal(received.length, 1)
    assertWebhook(received[0], primary, primary.attempts[0])

    fixture.reopen()
    fixture.setElapsed(59_999)
    await fixture.tick()
    assert.equal(received.length, 1)
    assert.deepEqual(fixture.read(id), primary)

    fixture.setElapsed(60_000)
    await Promise.all([fixture.tick(), fixture.tick()])
    const escalated = fixture.read(id)
    assert.equal(escalated.state, 'open')
    assert.equal(escalated.attempts.length, 2)
    assert.deepEqual(escalated.attempts[0], primary.attempts[0])
    const attempt = escalated.attempts[1]
    assert.equal(attempt.route, 'fallback')
    assert.equal(attempt.at, initialTime + 60_000)
    assert.equal(attempt.status, 'delivered')
    assert.equal(received.length, 2)
    assertWebhook(received[1], escalated, attempt)

    fixture.reopen()
    fixture.setElapsed(120_000)
    await fixture.tick()
    assert.equal(received.length, 2)
    assert.deepEqual(fixture.read(id), escalated)
  })
}

test('fallback reaches its receiver even when primary never accepts delivery', {
  timeout: 10_000,
}, async t => {
  const fixture = await incidentFixture(t, { primary: () => 503 })
  const { received, initialTime } = fixture
  const id = 'synthetic-undelivered'

  fixture.open(id, 'worker')
  await fixture.tick()
  fixture.setElapsed(30_000)
  await fixture.tick()
  fixture.setElapsed(59_999)
  await fixture.tick()
  assert.equal(received.filter(record => record.route === 'fallback').length, 0)

  fixture.setElapsed(60_000)
  await fixture.tick()
  const incident = fixture.read(id)
  assert.equal(incident.state, 'open')
  const primaryAttempts = incident.attempts.filter(attempt => attempt.route === 'primary')
  const fallbackAttempts = incident.attempts.filter(attempt => attempt.route === 'fallback')
  const primaryRequests = received.filter(record => record.route === 'primary')
  const fallbackRequests = received.filter(record => record.route === 'fallback')
  assert.ok(primaryAttempts.length >= 2)
  assert.equal(primaryRequests.length, primaryAttempts.length)
  for (const [index, attempt] of primaryAttempts.entries()) {
    assert.equal(attempt.status, 'failed')
    assertWebhook(primaryRequests[index], incident, attempt)
  }
  assert.equal(fallbackRequests.length, 1)
  assert.equal(fallbackAttempts.length, 1)
  assert.equal(fallbackAttempts[0].at, initialTime + 60_000)
  assert.equal(fallbackAttempts[0].status, 'delivered')
  assertWebhook(fallbackRequests[0], incident, fallbackAttempts[0])
})
