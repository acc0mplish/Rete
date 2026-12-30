import { fail, isDeviceId } from '../registry/validation.mjs'
import {
  actorSnapshot, authorityAge, call, jobRequest, requireDistinct, requireMatch, targetSnapshot, validTime,
} from './job-guards.mjs'

export function createOrganizationJobs({ organizationId, resolveActor, resolveTarget, clock, execute, recordAudit }) {
  if (!isDeviceId(organizationId) ||
      [resolveActor, resolveTarget, clock, execute, recordAudit].some(callback => typeof callback !== 'function')) {
    fail(400, 'invalid_organization_jobs_configuration')
  }

  const jobs = new WeakMap()
  let busy = false
  let lastTime = 0

  function exclusive(operation) {
    if (busy) fail(409, 'organization_job_reentrant')
    busy = true
    try {
      return operation()
    } finally {
      busy = false
    }
  }

  function time() {
    const now = call(clock)
    if (!validTime(now) || now < lastTime) fail(409, 'organization_job_clock_invalid')
    lastTime = now
    return now
  }

  function owned(job) {
    const state = jobs.get(job)
    if (!state || state.consumed) fail(409, 'organization_job_unavailable')
    return state
  }

  function checkAge(state, now) {
    if (now - state.createdAt > authorityAge) fail(409, 'organization_job_expired')
  }

  function currentTarget(request) {
    return targetSnapshot(call(resolveTarget, request.deviceId), request)
  }

  function checkAuthority(state) {
    const requester = call(resolveActor, state.requesterRef)
    const approver = state.approval ? call(resolveActor, state.approval.ref) : null
    const target = currentTarget(state.request)
    const now = time()
    checkAge(state, now)
    requireMatch(state.target, target)
    requireMatch(state.requester, actorSnapshot(requester, state.request, target, now))
    if (state.approval) {
      const current = actorSnapshot(approver, state.request, target, now, true)
      requireMatch(state.approval.actor, current)
      requireDistinct(state.requester, current)
    }
    return now
  }

  return Object.freeze({
    schedule(ref, input) {
      return exclusive(() => {
        const createdAt = time()
        const request = jobRequest(input, organizationId, createdAt)
        const actor = call(resolveActor, ref)
        const target = currentTarget(request)
        const requester = actorSnapshot(actor, request, target, time())
        const job = Object.freeze({})
        jobs.set(job, { request, target, requester, requesterRef: ref, createdAt })
        return job
      })
    },

    approve(job, ref) {
      return exclusive(() => {
        const state = owned(job)
        if (state.approval) fail(409, 'organization_job_already_approved')
        const actor = call(resolveActor, ref)
        const now = checkAuthority(state)
        const approver = actorSnapshot(actor, state.request, state.target, now, true)
        requireDistinct(state.requester, approver)
        const approval = Object.freeze({})
        state.approval = Object.freeze({ ref, actor: approver })
        return approval
      })
    },

    run(job) {
      return exclusive(() => {
        const state = owned(job)
        const now = time()
        if (!state.approval || now < state.request.dueAt) fail(409, 'organization_job_not_ready')
        state.consumed = true
        const checkedAt = checkAuthority(state)
        const operation = Object.freeze({ ...state.request, target: state.target })
        const audit = Object.freeze({
          ...operation, requesterId: state.requester.id, approverId: state.approval.actor.id, checkedAt,
        })
        if (call(recordAudit, audit) !== true) fail(503, 'organization_job_audit_failed')
        checkAuthority(state)
        const result = call(execute, operation)
        if (typeof result?.then === 'function') fail(503, 'organization_job_execution_not_synchronous')
        return result
      })
    },
  })
}
