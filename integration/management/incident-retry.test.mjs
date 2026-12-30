import assert from 'node:assert/strict'
import test from 'node:test'
import { DatabaseSync } from 'node:sqlite'
import { deferred, fixture, incident } from './incident-workflow-fixture.mjs'

const attempt = (route, number, at, status) => ({ route, attempt: number, at, status })
const event = (id, route, number) => ({ id, source: 'api', route, attempt: number })

test('retries at 30 seconds and falls back at 60 while unacknowledged', async t => {
  const { workflow, start, events, at } = fixture(t, {
    deliver(notice) {
      if (notice.attempt === 1 && notice.route === 'primary') return { accepted: true }
      return true
    },
  })
  workflow.open('north', incident('issue'))
  await workflow.tick('north')
  at(30_999)
  await workflow.tick('north')
  assert.deepEqual(events, [event('issue', 'primary', 1)])
  at(31_000)
  await workflow.tick('north')
  workflow.close()

  const reopened = start()
  at(60_999)
  await reopened.tick('north')
  assert.equal(events.length, 2)
  at(61_000)
  await reopened.tick('north')
  at(300_000)
  await reopened.tick('north')
  assert.deepEqual(events, [
    event('issue', 'primary', 1), event('issue', 'primary', 2), event('issue', 'fallback', 1),
  ])
  assert.deepEqual(reopened.read('north', 'issue').attempts, [
    attempt('primary', 1, 1000, 'failed'),
    attempt('primary', 2, 31_000, 'delivered'),
    attempt('fallback', 1, 61_000, 'delivered'),
  ])
})

test('shares a durable claim across instances and stops follow-ups after acknowledgement', async t => {
  const delivery = deferred()
  const { workflow, start, events, at } = fixture(t, { deliver: () => delivery.promise })
  const peer = start()
  workflow.open('admin', incident('issue'))
  const sending = workflow.tick('north')
  await peer.tick('north')
  assert.deepEqual(events, [event('issue', 'primary', 1)])
  assert.deepEqual(peer.read('north', 'issue').attempts, [attempt('primary', 1, 1000, 'pending')])
  peer.acknowledge('north', 'issue')
  delivery.resolve(true)
  await sending
  at(61_000)
  await peer.tick('north')
  assert.deepEqual(events, [event('issue', 'primary', 1)])
  assert.deepEqual(peer.read('north', 'issue').attempts, [attempt('primary', 1, 1000, 'delivered')])
})

test('closing during a send records unknown and ignores a late success', async t => {
  const delivery = deferred()
  const { workflow, start, events, at } = fixture(t, {
    deliver: notice => notice.route === 'primary' ? delivery.promise : true,
  })
  workflow.open('admin', incident('issue'))
  const sending = workflow.tick('north')
  workflow.close()
  const reopened = start()
  assert.deepEqual(reopened.read('north', 'issue').attempts, [attempt('primary', 1, 1000, 'unknown')])
  delivery.resolve(true)
  await sending
  at(31_000)
  await reopened.tick('north')
  at(61_000)
  await reopened.tick('north')
  assert.deepEqual(events, [event('issue', 'primary', 1), event('issue', 'fallback', 1)])
  assert.deepEqual(reopened.read('north', 'issue').attempts, [
    attempt('primary', 1, 1000, 'unknown'), attempt('fallback', 1, 61_000, 'delivered'),
  ])
})

test('ages an orphaned pending claim into unknown without replay', async t => {
  const { workflow, start, path, events, at } = fixture(t)
  workflow.open('admin', incident('issue'))
  workflow.close()
  const db = new DatabaseSync(path)
  try {
    db.prepare('INSERT INTO workflow_attempts VALUES (?, ?, ?, ?, ?, ?)')
      .run('org-a', 'issue', 'primary', 1, 1000, 'pending')
  } finally {
    db.close()
  }
  const reopened = start()
  at(30_999)
  await reopened.tick('north')
  assert.equal(reopened.read('north', 'issue').attempts[0].status, 'pending')
  at(31_000)
  await reopened.tick('north')
  assert.equal(reopened.read('north', 'issue').attempts[0].status, 'unknown')
  at(61_000)
  await reopened.tick('north')
  assert.deepEqual(events, [event('issue', 'fallback', 1)])
})

test('rechecks authorization before subsequent sends and keeps rejected errors private', async t => {
  const gate = deferred()
  const { workflow, events, at, grants } = fixture(t, {
    async deliver(notice) {
      if (notice.id === 'first') {
        await gate.promise
        throw new Error('synthetic private diagnostic')
      }
      return true
    },
  })
  workflow.open('admin', incident('first'))
  workflow.open('admin', incident('second'))
  const sending = workflow.tick('north')
  grants.set('north', { ...grants.get('north'), sites: ['south'] })
  gate.resolve()
  await sending
  at(61_000)
  await workflow.tick('north')
  assert.deepEqual(events, [event('first', 'primary', 1)])
  assert.deepEqual(workflow.read('admin', 'first').attempts, [attempt('primary', 1, 1000, 'failed')])
})

test('bounds both routes even when every delivery fails', async t => {
  const { workflow, events, at } = fixture(t, { deliver: () => false })
  workflow.open('admin', incident('issue'))
  for (const time of [1000, 31_000, 61_000, 91_000, 121_000]) {
    at(time)
    await workflow.tick('north')
  }
  assert.deepEqual(events, [
    event('issue', 'primary', 1), event('issue', 'primary', 2), event('issue', 'fallback', 1),
  ])
  assert.ok(workflow.read('north', 'issue').attempts.every(row => row.status === 'failed'))
})

test('a new login by the same admin cannot inherit a suspended tick', async t => {
  const gate = deferred()
  const { workflow, grants, events } = fixture(t, { deliver: () => gate.promise })
  workflow.open('north', incident('first'))
  workflow.open('north', incident('second'))
  const sending = workflow.tick('north')
  assert.deepEqual(events, [event('first', 'primary', 1)])
  grants.set('north', { ...grants.get('north'), login: 'replacement' })
  gate.resolve(true)
  await sending
  assert.deepEqual(events, [event('first', 'primary', 1)])
  assert.deepEqual(workflow.read('north', 'second').attempts, [])
  await workflow.tick('north')
  assert.deepEqual(events, [event('first', 'primary', 1), event('second', 'primary', 1)])
})

test('replacement of a static grant without a login also stops a suspended tick', async t => {
  const gate = deferred()
  const { workflow, grants, events } = fixture(t, { deliver: () => gate.promise })
  const grant = { ...grants.get('north'), login: undefined }
  grants.set('north', grant)
  workflow.open('north', incident('first'))
  workflow.open('north', incident('second'))
  const sending = workflow.tick('north')
  grants.set('north', { ...grant })
  gate.resolve(true)
  await sending
  assert.deepEqual(events, [event('first', 'primary', 1)])
})

test('skipping the retry tick persists fallback before primary retry at the same time', async t => {
  const { workflow, start, events, at } = fixture(t, { deliver: e => e.route === 'fallback' })
  workflow.open('north', incident('case'))
  await workflow.tick('north')
  at(61_000)
  await workflow.tick('north')
  assert.deepEqual(events, [
    event('case', 'primary', 1), event('case', 'fallback', 1), event('case', 'primary', 2),
  ])
  workflow.close()
  assert.deepEqual(start().read('north', 'case').attempts, [
    attempt('primary', 1, 1000, 'failed'),
    attempt('fallback', 1, 61_000, 'delivered'),
    attempt('primary', 2, 61_000, 'failed'),
  ])
})
