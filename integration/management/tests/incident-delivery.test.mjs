import assert from 'node:assert/strict'
import test from 'node:test'
import { assertWebhook, incidentFixture } from './incident-webhook.mjs'

test('failed primary delivery retries after 30 seconds and acknowledgement stops notices', {
  timeout: 10_000,
}, async t => {
  const fixture = await incidentFixture(t, { primary: count => count === 1 ? 503 : 204 })
  const { initialTime, received } = fixture
  const id = 'synthetic-retry'

  fixture.open(id, 'api')
  await fixture.tick()
  const failed = fixture.read(id)
  assert.equal(failed.id, id)
  assert.equal(failed.source, 'api')
  assert.equal(failed.openedAt, initialTime)
  assert.equal(failed.state, 'open')
  const firstAttempt = failed.attempts[0]?.attempt
  assert.deepEqual(failed.attempts, [
    { route: 'primary', attempt: firstAttempt, at: initialTime, status: 'failed' },
  ])
  assert.equal(received.length, 1)
  assertWebhook(received[0], failed, failed.attempts[0])

  fixture.reopen()
  assert.deepEqual(fixture.read(id), failed)
  fixture.setElapsed(29_999)
  await fixture.tick()
  assert.equal(received.length, 1)
  assert.deepEqual(fixture.read(id), failed)

  fixture.setElapsed(30_000)
  await Promise.all([fixture.tick(), fixture.tick()])
  await fixture.tick()
  const retried = fixture.read(id)
  assert.equal(retried.state, 'open')
  const retryAttempt = retried.attempts[1]?.attempt
  assert.notEqual(retryAttempt, firstAttempt)
  assert.deepEqual(retried.attempts, [
    ...failed.attempts,
    { route: 'primary', attempt: retryAttempt, at: initialTime + 30_000, status: 'delivered' },
  ])
  assert.equal(received.length, 2)
  assertWebhook(received[1], retried, retried.attempts[1])

  fixture.acknowledge(id)
  const acknowledged = fixture.read(id)
  assert.equal(acknowledged.state, 'acknowledged')
  assert.deepEqual(acknowledged.attempts, retried.attempts)
  fixture.reopen()
  fixture.setElapsed(120_000)
  await fixture.tick()
  assert.equal(received.length, 2)
  assert.deepEqual(fixture.read(id), acknowledged)
})
