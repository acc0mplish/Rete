import assert from 'node:assert/strict'
import test from 'node:test'
import { createOrganizationJobs } from './jobs.mjs'

const now = 1_800_000_000_000
const denied = { status: 403, code: 'organization_job_actor_denied' }
const request = { organizationId: 'org', deviceId: 'device', action: 'export', dueAt: now }

function fixture() {
  const grants = {
    requester: ['export', 'device.read'],
    approver: ['export', 'device.read', 'request.approve'],
  }
  const state = { audits: 0, executions: 0, onAudit: () => {} }
  const jobs = createOrganizationJobs({
    organizationId: 'org',
    clock: () => now,
    resolveActor: id => ({
      organizationId: 'org', id, issuer: 'fixture', subject: id, label: id,
      enabled: true, role: 'admin', mfa: true, source: 'local', syncedAt: now - 300_000,
      permissions: grants[id], sites: ['site'], groups: ['group'],
      revision: 'r1', scopeRevision: 's1', sessionRevision: 'login-' + id,
    }),
    resolveTarget: id => ({ id, organizationId: 'org', siteId: 'site', groupId: 'group', generation: 1 }),
    recordAudit: () => {
      state.audits++
      state.onAudit()
      return true
    },
    execute: () => ++state.executions,
  })
  return { jobs, state, revoke: (id, grant) => {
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
