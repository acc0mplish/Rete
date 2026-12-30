import assert from 'node:assert/strict'
import test from 'node:test'
import { setup } from './organization/job-session/fixture.mjs'
import { incoming } from './organization/oidc-fixture.mjs'
import './organization/job-session/audit.test.mjs'
import './organization/job-session/login-observer.test.mjs'

const authorityAge = 300_000

async function approved(fixture) {
  const { jobs, signedRequest, command } = fixture
  const admin = await signedRequest('admin')
  const reviewer = await signedRequest('reviewer')
  const job = jobs.schedule(admin, command())
  jobs.approve(job, reviewer)
  return { job, admin, reviewer }
}

test('signed advisory jobs need two principals, yield an opaque approval and run once', async t => {
  const audit = []
  const { jobs, signedRequest, command, snapshot } = await setup(t, event => {
    audit.push(event)
    return true
  })
  const admin = await signedRequest('admin')
  const secondAdminLogin = await signedRequest('admin')
  const reviewer = await signedRequest('reviewer')
  const viewer = await signedRequest('viewer')
  const input = command()
  const before = snapshot()
  const job = jobs.schedule(admin, input)
  assert.equal(typeof job, 'object')
  assert.deepEqual(Reflect.ownKeys(job), [])
  assert.throws(() => jobs.run(job))
  for (const req of [admin, secondAdminLogin, viewer]) {
    assert.throws(() => jobs.approve(job, req))
  }
  assert.equal(audit.length, 0)

  const approval = jobs.approve(job, reviewer)
  assert.equal(typeof approval, 'object')
  assert.notEqual(approval, job)
  assert.deepEqual(Reflect.ownKeys(approval), [])
  assert.throws(() => jobs.approve(job, reviewer))
  assert.throws(() => jobs.run(approval))

  const result = jobs.run(job)
  assert.deepEqual(result, { status: 'reviewed' })
  assert.ok(Object.isFrozen(result))
  assert.throws(() => jobs.run(job))
  assert.deepEqual(snapshot(), before)
  assert.equal(audit.length, 1)
  assert.equal(audit[0].requesterId, 'admin')
  assert.equal(audit[0].approverId, 'reviewer')
  const serialized = JSON.stringify({ job, approval, result, audit })
  for (const req of [admin, secondAdminLogin, reviewer, viewer]) {
    assert.ok(!serialized.includes(req.headers.cookie.split('=')[1]), 'session cookie leaked')
  }
  assert.ok(!/synthetic-secret|synthetic-access-token|(?:admin|reviewer)-subject/.test(serialized),
    'credentials or signed subjects leaked')
})

test('scheduling and approval reject missing MFA, unsigned requests and duplicate cookies', async t => {
  const { jobs, signedRequest, command } = await setup(t)
  const admin = await signedRequest('admin')
  const reviewer = await signedRequest('reviewer')
  const viewer = await signedRequest('viewer')
  const withoutMfa = await signedRequest('admin', ['pwd'])
  const reviewerWithoutMfa = await signedRequest('reviewer', ['pwd'])
  const duplicate = req => incoming('GET', '/', { cookie: [req.headers.cookie, req.headers.cookie].join('; ') })
  const unsigned = { ...incoming('GET', '/'), issuer: 'https://localhost:19443', subject: 'admin-subject', mfa: true }
  for (const req of [unsigned, withoutMfa, viewer, duplicate(admin)]) {
    assert.throws(() => jobs.schedule(req, command()))
  }
  const job = jobs.schedule(admin, command())
  for (const req of [unsigned, reviewerWithoutMfa, viewer, duplicate(reviewer)]) {
    assert.throws(() => jobs.approve(job, req))
  }
  jobs.approve(job, reviewer)
  assert.deepEqual(jobs.run(job), { status: 'reviewed' })
})

test('commands reject foreign organizations, invalid target scope and unexpected fields', async t => {
  const { jobs, signedRequest, command } = await setup(t)
  const admin = await signedRequest('admin')
  for (const override of [
    { organizationId: 'another-org' }, { deviceId: 'unknown-device' }, { deviceId: 'excluded-device' },
    { action: 'deploy' },
    { siteId: 's1' }, { groupId: 'caller-group' }, { generation: 1 },
  ]) {
    assert.throws(() => jobs.schedule(admin, { ...command(), ...override }))
  }
})

for (const id of ['admin', 'reviewer']) {
  test(`execution consumes a job when ${id} loses directory authority`, async t => {
    let audits = 0
    const fixture = await setup(t, () => { audits++; return true })
    const { jobs, revoke } = fixture
    const { job } = await approved(fixture)
    revoke(id)
    assert.throws(() => jobs.run(job))
    assert.throws(() => jobs.run(job))
    assert.equal(audits, 0)
  })

  test(`logging out ${id} invalidates its exact signed login at execution`, async t => {
    let audits = 0
    const fixture = await setup(t, () => { audits++; return true })
    const { jobs, logout, signedRequest, command } = fixture
    const { job, admin, reviewer } = await approved(fixture)
    await logout(id === 'admin' ? admin : reviewer)
    const replacement = await signedRequest(id)
    assert.throws(() => jobs.run(job))
    assert.throws(() => jobs.run(job))
    assert.equal(audits, 0)

    const next = jobs.schedule(id === 'admin' ? replacement : admin, command())
    jobs.approve(next, id === 'reviewer' ? replacement : reviewer)
    assert.deepEqual(jobs.run(next), { status: 'reviewed' })
  })
}

for (const change of ['move', 'replace']) {
  test(`current registry and inventory invalidate approval after target ${change}`, async t => {
    let audits = 0
    const fixture = await setup(t, () => { audits++; return true })
    const { jobs, command } = fixture
    const { job, admin, reviewer } = await approved(fixture)
    fixture[change]()
    assert.throws(() => jobs.run(job))
    assert.equal(audits, 0)

    const next = jobs.schedule(admin, command())
    jobs.approve(next, reviewer)
    assert.deepEqual(jobs.run(next), { status: 'reviewed' })
    assert.equal(audits, 1)
  })
}

test('approved jobs respect due time and expire after the authority window', async t => {
  let audits = 0
  const fixture = await setup(t, () => { audits++; return true })
  const { jobs, signedRequest, command, advance, sync } = fixture
  const admin = await signedRequest('admin')
  const reviewer = await signedRequest('reviewer')
  const delayed = command()
  delayed.dueAt += 1000
  const job = jobs.schedule(admin, delayed)
  jobs.approve(job, reviewer)
  assert.throws(() => jobs.run(job))
  assert.equal(audits, 0)
  advance(1000)
  assert.deepEqual(jobs.run(job), { status: 'reviewed' })

  const expired = jobs.schedule(admin, command())
  jobs.approve(expired, reviewer)
  const pending = jobs.schedule(admin, command())
  advance(authorityAge + 1)
  assert.throws(() => jobs.schedule(admin, command()))
  sync()
  assert.throws(() => jobs.approve(pending, reviewer))
  assert.throws(() => jobs.run(expired))
  assert.equal(audits, 1)
})
