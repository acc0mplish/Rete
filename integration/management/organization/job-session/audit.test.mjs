import assert from 'node:assert/strict'
import test from 'node:test'
import { setup } from './fixture.mjs'

async function ready(t, audit) {
  let fixture
  let job
  const events = []
  fixture = await setup(t, event => {
    events.push(event)
    return audit(event, { fixture, job })
  })
  const admin = await fixture.signedRequest('admin')
  const reviewer = await fixture.signedRequest('reviewer')
  job = fixture.jobs.schedule(admin, fixture.command())
  const approval = fixture.jobs.approve(job, reviewer)
  return { ...fixture, fixture, admin, reviewer, job, approval, events }
}

test('audit returning false denies and consumes the job', async t => {
  const { jobs, job, events } = await ready(t, () => false)
  assert.throws(() => jobs.run(job))
  assert.equal(events.length, 1)
  assert.throws(() => jobs.run(job))
  assert.equal(events.length, 1)
})

test('audit exception denies and consumes the job', async t => {
  const { jobs, job, events } = await ready(t, () => {
    throw new Error('synthetic-audit-secret')
  })
  assert.throws(() => jobs.run(job))
  assert.equal(events.length, 1)
  assert.throws(() => jobs.run(job))
  assert.equal(events.length, 1)
})

test('async audit resolution denies and consumes the job', async t => {
  const { jobs, job, events } = await ready(t, () => Promise.resolve(true))
  assert.throws(() => jobs.run(job))
  assert.equal(events.length, 1)
  assert.throws(() => jobs.run(job))
  assert.equal(events.length, 1)
})

for (const actor of ['admin', 'reviewer']) {
  test(`revoking ${actor} during audit denies and consumes the job`, async t => {
    const { jobs, job, events } = await ready(t, (event, { fixture }) => {
      fixture.revoke(actor)
      return true
    })
    assert.throws(() => jobs.run(job))
    assert.equal(events.length, 1)
    assert.throws(() => jobs.run(job))
    assert.equal(events.length, 1)
  })
}

for (const mutation of ['move', 'replace']) {
  test(`${mutation} during audit denies and consumes the job`, async t => {
    const { jobs, job, events } = await ready(t, (event, { fixture }) => {
      fixture[mutation]()
      return true
    })
    assert.throws(() => jobs.run(job))
    assert.equal(events.length, 1)
    assert.throws(() => jobs.run(job))
    assert.equal(events.length, 1)
  })
}

test('reentrant run during audit denies and consumes the job', async t => {
  const { jobs, job, events } = await ready(t, (event, current) => {
    current.fixture.jobs.run(current.job)
    return true
  })
  assert.throws(() => jobs.run(job))
  assert.equal(events.length, 1)
  assert.throws(() => jobs.run(job))
  assert.equal(events.length, 1)
})

test('completed review is frozen, safe to audit and not reusable', async t => {
  const { jobs, job, approval, events, admin, reviewer } = await ready(t, () => true)
  assert.ok(job && typeof job === 'object')
  assert.ok(approval && typeof approval === 'object')
  const result = jobs.run(job)
  assert.equal(Object.isFrozen(result), true)
  assert.deepEqual(result, { status: 'reviewed' })
  assert.equal(events.length, 1)
  const serialized = JSON.stringify(events[0])
  for (const req of [admin, reviewer]) {
    const cookie = [req.headers?.cookie].flat().filter(Boolean).join('; ')
    assert.notEqual(cookie, '')
    const value = cookie.split('=').slice(1).join('=').split(';')[0]
    assert.notEqual(value, '')
    assert.equal(serialized.includes(cookie), false)
    assert.equal(serialized.includes(value), false)
  }
  for (const secret of ['__Host-rete-session', 'synthetic-access-token', 'synthetic-secret']) {
    assert.equal(serialized.includes(secret), false)
  }
  assert.throws(() => jobs.run(job))
  assert.throws(() => jobs.approve(job, reviewer))
  assert.equal(events.length, 1)
})
