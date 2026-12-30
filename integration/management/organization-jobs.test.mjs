import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createOrganizationJobs } from './organization/jobs.mjs'

const start = 1_800_000_000_000
const request = Object.freeze({
  organizationId: 'org-a', deviceId: 'device-a', action: 'session.run', dueAt: start + 100,
})

function actor(id, overrides = {}, mfa = true) {
  return {
    organizationId: 'org-a', id, issuer: 'fixture', subject: id, label: id,
    role: 'admin', source: 'local', enabled: true,
    permissions: id === 'requester' ? ['session.run'] : ['session.run', 'request.approve'],
    sites: ['site-a', 'site-b'], groups: ['group-a', 'group-b'], revision: 'r1', syncedAt: start,
    sessionRevision: 'login-' + id, scopeRevision: 'scope-' + id,
    ...overrides,
    mfa,
  }
}

function fixture() {
  const requester = Object.freeze({})
  const approver = Object.freeze({})
  const actors = new Map([[requester, actor('requester')], [approver, actor('approver')]])
  const target = { id: 'device-a', organizationId: 'org-a', siteId: 'site-a', groupId: 'group-a', generation: 1 }
  const state = { now: start, target, executions: [], audits: [], audit: () => true }
  const jobs = createOrganizationJobs({
    organizationId: 'org-a',
    resolveActor: ref => actors.get(ref) ?? null,
    resolveTarget: id => id === state.target.id ? state.target : null,
    clock: () => state.now,
    recordAudit: event => {
      state.audits.push(event)
      return state.audit(event)
    },
    execute: operation => {
      state.executions.push(operation)
      state.duringExecution?.()
      return 'fixture-executed'
    },
  })
  return { jobs, actors, state, requester, approver }
}

function approved(f) {
  const job = f.jobs.schedule(f.requester, request)
  assert.ok(Object.isFrozen(job))
  const approval = f.jobs.approve(job, f.approver)
  assert.ok(Object.isFrozen(approval))
  assert.deepEqual(Object.keys(job), [])
  assert.deepEqual(Object.keys(approval), [])
  return job
}

test('executes once after due time and rejects foreign handles and reentry', () => {
  const f = fixture()
  const other = fixture()
  const job = approved(f)
  assert.throws(() => other.jobs.run(job))
  assert.throws(() => f.jobs.run(Object.freeze({})))
  assert.throws(() => f.jobs.approve(job, f.approver))
  assert.throws(() => f.jobs.run(job))
  f.state.now = request.dueAt
  f.state.duringExecution = () => assert.throws(() => f.jobs.run(job))
  assert.equal(f.jobs.run(job), 'fixture-executed')
  assert.throws(() => f.jobs.run(job))
  assert.equal(f.state.executions.length, 1)
  assert.equal(f.state.audits.length, 1)
  assert.equal(f.state.audits[0].requesterId, 'requester')
  assert.equal(f.state.audits[0].approverId, 'approver')
})

test('denies request, actor and target from a second organization', () => {
  const f = fixture()
  assert.throws(() => f.jobs.schedule(f.requester, { ...request, organizationId: 'org-b' }))
  const job = f.jobs.schedule(f.requester, request)
  f.actors.set(f.approver, actor('approver', { organizationId: 'org-b' }))
  assert.throws(() => f.jobs.approve(job, f.approver))
  f.state.target.organizationId = 'org-b'
  assert.throws(() => f.jobs.schedule(f.requester, request))
  assert.equal(f.state.executions.length, 0)
})

for (const [name, changed, mfa] of [
  ['same account with different issuer', { id: 'requester', issuer: 'other-fixture' }],
  ['same issuer and subject with different account', { subject: 'requester' }],
  ['missing action permission', { permissions: ['request.approve'] }],
  ['missing approval permission', { permissions: ['session.run'] }],
  ['missing group scope', { groups: ['group-b'] }],
  ['missing site scope', { sites: ['site-b'] }],
  ['missing admin MFA', {}, false],
]) {
  test(`rejects approval with ${name}`, () => {
    const f = fixture()
    const job = f.jobs.schedule(f.requester, request)
    f.actors.set(f.approver, actor('approver', changed, mfa))
    assert.throws(() => f.jobs.approve(job, f.approver))
    assert.equal(f.state.executions.length, 0)
  })
}

for (const [name, change] of [
  ['a group move within allowed scope', f => { f.state.target.groupId = 'group-b' }],
  ['target re-registration', f => { f.state.target.generation++ }],
  ['requester revision change', f => f.actors.set(f.requester, actor('requester', { revision: 'r2' }))],
  ['approver role switch', f => f.actors.set(f.approver, actor('approver', { role: 'viewer' }))],
  ['requester authority revoked', f => f.actors.set(f.requester, actor('requester', { enabled: false }))],
  ['authority exceeds five minutes', f => { f.state.now = start + 300_001 }],
]) {
  test(`blocks execution after ${name}`, () => {
    const f = fixture()
    const job = approved(f)
    f.state.now = request.dueAt
    change(f)
    assert.throws(() => f.jobs.run(job))
    assert.equal(f.state.executions.length, 0)
    assert.equal(f.state.audits.length, 0)
  })
}

test('rejects clock regression and excessive scheduling delay', () => {
  const f = fixture()
  const job = approved(f)
  f.state.now = request.dueAt + 1
  assert.throws(() => f.jobs.schedule(f.requester, { ...request, dueAt: f.state.now + 300_001 }))
  f.state.now = request.dueAt
  assert.throws(() => f.jobs.run(job), { code: 'organization_job_clock_invalid' })
  assert.equal(f.state.executions.length, 0)
})

test('consumes a due run when audit fails', () => {
  const f = fixture()
  const job = approved(f)
  f.state.now = request.dueAt
  f.state.audit = () => false
  assert.throws(() => f.jobs.run(job), { code: 'organization_job_audit_failed' })
  f.state.audit = () => true
  assert.throws(() => f.jobs.run(job))
  assert.equal(f.state.executions.length, 0)
})

test('rechecks target and both actors after the audit callback', () => {
  for (const change of [
    f => { f.state.target.groupId = 'group-b' },
    f => f.actors.delete(f.requester),
    f => f.actors.delete(f.approver),
  ]) {
    const f = fixture()
    const job = approved(f)
    f.state.now = request.dueAt
    f.state.audit = () => {
      assert.throws(() => f.jobs.run(job))
      change(f)
      return true
    }
    assert.throws(() => f.jobs.run(job))
    assert.equal(f.state.audits.length, 1)
    assert.equal(f.state.executions.length, 0)
  }
})

for (const key of ['scopeRevision', 'sessionRevision']) {
  test(`requires explicit ${key} at schedule and approval`, () => {
    for (const value of [undefined, null, '', '  ', '*', 1, {}]) {
      const f = fixture()
      const job = f.jobs.schedule(f.requester, request)
      f.actors.get(f.approver)[key] = value
      assert.throws(() => f.jobs.approve(job, f.approver), { status: 403 })
      f.actors.get(f.requester)[key] = value
      assert.throws(() => f.jobs.schedule(f.requester, request), { status: 403 })
    }
    const f = fixture()
    const job = f.jobs.schedule(f.requester, request)
    f.actors.get(f.requester)[key] += ' '
    assert.throws(() => f.jobs.approve(job, f.approver), { status: 409 })
  })

  test(`checks both actors' ${key} before and after audit`, () => {
    for (const ref of ['requester', 'approver']) {
      for (const value of [undefined, ' ', 'replacement']) {
        for (const duringAudit of [false, true]) {
          const f = fixture()
          const job = approved(f)
          f.state.now = request.dueAt
          const change = () => { f.actors.get(f[ref])[key] = value }
          if (duringAudit) f.state.audit = () => { change(); return true }
          else change()
          assert.throws(() => f.jobs.run(job), { status: value === 'replacement' ? 409 : 403 })
          assert.equal(f.state.audits.length, Number(duringAudit))
          assert.equal(f.state.executions.length, 0)
        }
      }
    }
  })
}
