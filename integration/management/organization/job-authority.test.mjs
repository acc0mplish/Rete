import assert from 'node:assert/strict'
import test from 'node:test'
import { createOrganizationJobs } from './jobs.mjs'

const now = 1_800_000_000_000
const denied = { status: 403, code: 'organization_job_actor_denied' }
const request = { organizationId: 'org', deviceId: 'device', action: 'export', dueAt: now }
const invalidRequest = { status: 400, code: 'invalid_organization_job' }

test('job request rejects inherited required properties', () => {
  const { jobs } = fixture()
  const inherited = Object.create(request)
  assert.throws(() => jobs.schedule('requester', inherited), invalidRequest)
})

test('job request rejects accessors without invoking getters', () => {
  const { jobs } = fixture()
  let getterCalls = 0
  const accessor = {
    ...request,
    get deviceId() {
      getterCalls++
      return 'device'
    },
  }
  assert.throws(() => jobs.schedule('requester', accessor), invalidRequest)
  assert.equal(getterCalls, 0)
})

test('job request rejects unknown and symbol extra properties', () => {
  const { jobs } = fixture()
  assert.throws(() => jobs.schedule('requester', { ...request, extra: true }), invalidRequest)
  assert.throws(() => jobs.schedule('requester', { ...request, [Symbol('extra')]: true }), invalidRequest)
})

test('job request rejects non-enumerable extra properties', () => {
  const { jobs } = fixture()
  const hidden = { ...request }
  Object.defineProperty(hidden, 'extra', { value: true })
  assert.throws(() => jobs.schedule('requester', hidden), invalidRequest)
})

function fixture() {
  const grants = {
    requester: ['export', 'device.read'],
    approver: ['export', 'device.read', 'request.approve'],
  }
  const state = {
    now, syncedAt: now - 300_000, site: 'site', generation: 1,
    subjects: { requester: 'requester', approver: 'approver' },
    sessions: { requester: 'login-requester', approver: 'login-approver' },
    auditResult: true,
    audits: 0, executions: 0, onAudit: () => {},
  }
  const jobs = createOrganizationJobs({
    organizationId: 'org',
    clock: () => state.now,
    resolveActor: id => ({
      organizationId: 'org', id, issuer: 'fixture', subject: state.subjects[id], label: id,
      enabled: true, role: 'admin', mfa: true, source: 'local', syncedAt: state.syncedAt,
      permissions: grants[id], sites: ['site', 'moved'], groups: ['group'],
      revision: 'r1', scopeRevision: 's1', sessionRevision: state.sessions[id],
    }),
    resolveTarget: id => ({
      id, organizationId: 'org', siteId: state.site, groupId: 'group', generation: state.generation,
    }),
    recordAudit: () => {
      state.audits++
      state.onAudit()
      return state.auditResult
    },
    execute: () => ++state.executions,
  })
  return { jobs, state, advance: ms => { state.now += ms }, revoke: (id, grant) => {
    grants[id] = grants[id].filter(item => item !== grant)
  } }
}

test('scheduled export accepts both grants at the exact freshness limit', () => {
  const { jobs } = fixture()
  const job = jobs.schedule('requester', request)
  jobs.approve(job, 'approver')
  assert.equal(jobs.run(job), 1)
})

for (const grant of ['device.read', 'export']) {
  test(`scheduled export requires requester ${grant} at scheduling`, () => {
    const { jobs, revoke } = fixture()
    revoke('requester', grant)
    assert.throws(() => jobs.schedule('requester', request), denied)
  })

  for (const id of ['requester', 'approver']) {
    test(`scheduled export checks ${id} ${grant} at approval and around audit`, () => {
      for (const phase of ['approval', 'before audit', 'during audit']) {
        const { jobs, state, revoke } = fixture()
        const job = jobs.schedule('requester', request)
        if (phase === 'approval') {
          revoke(id, grant)
          assert.throws(() => jobs.approve(job, 'approver'), denied)
        } else {
          jobs.approve(job, 'approver')
          if (phase === 'before audit') revoke(id, grant)
          else state.onAudit = () => revoke(id, grant)
          assert.throws(() => jobs.run(job), denied)
        }
        assert.equal(state.audits, phase === 'during audit' ? 1 : 0)
        assert.equal(state.executions, 0)
      }
    })
  }
}

const unavailable = { status: 409, code: 'organization_job_unavailable' }
const reentrant = { status: 409, code: 'organization_job_reentrant' }
const changed = { status: 409, code: 'organization_job_authority_changed' }

function approvedFixture() {
  const f = fixture()
  const job = f.jobs.schedule('requester', request)
  f.jobs.approve(job, 'approver')
  return { ...f, job }
}

const scenarios = [
  ['role loss', ({ revoke }, id) => revoke(id, id === 'requester' ? 'export' : 'request.approve'), denied],
  ['session replacement', ({ state }, id) => { state.sessions[id] += '-next' }, changed],
  ['subject replacement', ({ state }, id) => { state.subjects[id] += '-next' }, changed],
  ['target moved', ({ state }) => { state.site = 'moved' }, changed],
  ['target generation changed', ({ state }) => { state.generation += 1 }, changed],
]

for (const [name, apply, error] of scenarios) {
  for (const id of name.startsWith('target') ? ['requester'] : ['requester', 'approver']) {
    test(`${name} for ${id} yields 0 executions where the authorized call yields 1`, () => {
      const control = approvedFixture()
      assert.equal(control.jobs.run(control.job), 1)
      assert.equal(control.state.audits, 1)
      const phases = id === 'requester' ? ['approval', 'before audit', 'during audit'] : ['before audit', 'during audit']
      for (const phase of phases) {
        const f = fixture()
        const job = f.jobs.schedule('requester', request)
        if (phase === 'approval') {
          apply(f, id)
          assert.throws(() => f.jobs.approve(job, 'approver'), error)
        } else {
          f.jobs.approve(job, 'approver')
          if (phase === 'before audit') apply(f, id)
          else f.state.onAudit = () => apply(f, id)
          assert.throws(() => f.jobs.run(job), error)
          assert.throws(() => f.jobs.run(job), unavailable)
        }
        assert.equal(f.state.audits, phase === 'during audit' ? 1 : 0)
        assert.equal(f.state.executions, 0)
      }
    })
  }
}

test('directory sync age crossing 300000 to 300001 ms during recordAudit blocks execution', () => {
  const atLimit = approvedFixture()
  assert.equal(atLimit.state.now - atLimit.state.syncedAt, 300_000)
  assert.equal(atLimit.jobs.run(atLimit.job), 1)

  const stale = approvedFixture()
  stale.advance(1)
  assert.throws(() => stale.jobs.run(stale.job), denied)
  assert.equal(stale.state.audits, 0)

  const crossing = approvedFixture()
  crossing.state.onAudit = () => {
    assert.equal(crossing.state.now - crossing.state.syncedAt, 300_000)
    crossing.advance(1)
    assert.equal(crossing.state.now - crossing.state.syncedAt, 300_001)
  }
  assert.throws(() => crossing.jobs.run(crossing.job), denied)
  assert.throws(() => crossing.jobs.run(crossing.job), unavailable)
  assert.equal(crossing.state.audits, 1)
  assert.equal(crossing.state.executions, 0)
})

test('reentrant run during audit is rejected, outer run executes once, consumed jobs are not retried', () => {
  const { jobs, state, job } = approvedFixture()
  let reentrantError
  state.onAudit = () => {
    try { jobs.run(job) } catch (error) { reentrantError = error }
  }
  assert.equal(jobs.run(job), 1)
  assert.equal(reentrantError?.status, reentrant.status)
  assert.equal(reentrantError?.code, reentrant.code)
  assert.equal(state.audits, 1)
  assert.equal(state.executions, 1)
  assert.throws(() => jobs.run(job), unavailable)

  const failed = approvedFixture()
  failed.state.onAudit = () => { failed.state.auditResult = false }
  assert.throws(() => failed.jobs.run(failed.job), { status: 503, code: 'organization_job_audit_failed' })
  assert.throws(() => failed.jobs.run(failed.job), unavailable)
  assert.equal(failed.state.audits, 1)
  assert.equal(failed.state.executions, 0)
})
