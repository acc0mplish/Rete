import { types } from 'node:util'
import { fail } from '../../registry/validation.mjs'
import { authorityAge, validTime } from '../job-guards.mjs'
import { createOrganizationJobs } from '../jobs.mjs'
import { createJobAuthority } from './authority.mjs'
import { commandData, jobLoginRequest } from './guards.mjs'

const capacity = 256
const reviewed = Object.freeze({ status: 'reviewed' })

export function createSessionJobs(options) {
  const { organizationId, authenticate, jobAudit } = options
  const pending = new Map()
  let busy = false
  let reentered = false
  let lastTime = 0

  function checkReentry() {
    if (reentered) fail(409, 'organization_job_reentrant')
  }

  function exclusive(operation) {
    if (busy) {
      reentered = true
      checkReentry()
    }
    busy = true
    reentered = false
    try {
      const result = operation()
      checkReentry()
      return result
    } catch (error) {
      if (reentered) checkReentry()
      if ([400, 401, 403, 409, 503].includes(error?.status)) {
        fail(error.status, 'organization_job_denied')
      }
      fail(503, 'organization_job_denied')
    } finally {
      busy = false
    }
  }

  function clock() {
    const now = options.clock()
    checkReentry()
    if (!validTime(now) || now < lastTime) fail(409, 'organization_job_clock_invalid')
    lastTime = now
    return now
  }

  function loginRef(req) {
    const login = authenticate(jobLoginRequest(req))
    if (login?.mfa !== true || login.organizationId !== organizationId || !login.sessionRevision) {
      fail(401, 'organization_job_login_required')
    }
    return login.sessionRevision
  }

  function lookup(job, now) {
    const entry = pending.get(job)
    if (!entry) fail(409, 'organization_job_unavailable')
    if (now - entry.createdAt > authorityAge) {
      pending.delete(job)
      fail(409, 'organization_job_expired')
    }
    return entry
  }

  return Object.freeze({
    schedule(req, command) {
      return exclusive(() => {
        const ref = loginRef(req)
        const input = commandData(command)
        const createdAt = clock()
        for (const [job, entry] of pending) {
          if (createdAt - entry.createdAt > authorityAge) pending.delete(job)
        }
        if (pending.size >= capacity) fail(409, 'organization_job_capacity')
        const authority = createJobAuthority(options, input.deviceId, clock)
        const engine = createOrganizationJobs({
          organizationId, clock,
          resolveActor: authority.resolveActor,
          resolveTarget: authority.resolveTarget,
          recordAudit(event) {
            checkReentry()
            const result = jobAudit(event)
            if (types.isPromise(result)) Promise.prototype.then.call(result, undefined, () => {})
            checkReentry()
            return result === true
          },
          execute() {
            checkReentry()
            return reviewed
          },
        })
        const job = engine.schedule(ref, input)
        checkReentry()
        pending.set(job, { engine, authority, createdAt, dueAt: input.dueAt, approved: false })
        return job
      })
    },

    approve(job, req) {
      return exclusive(() => {
        const entry = lookup(job, clock())
        try {
          const approval = entry.engine.approve(job, loginRef(req))
          checkReentry()
          entry.approved = true
          return approval
        } catch (error) {
          if (reentered) pending.delete(job)
          throw error
        } finally {
          entry.authority.reset()
        }
      })
    },

    run(job) {
      return exclusive(() => {
        const entry = pending.get(job)
        if (!entry?.approved) fail(409, 'organization_job_not_ready')
        let now
        try {
          now = clock()
          lookup(job, now)
        } catch (error) {
          pending.delete(job)
          throw error
        }
        if (now < entry.dueAt) fail(409, 'organization_job_not_ready')
        pending.delete(job)
        return entry.engine.run(job)
      })
    },
  })
}
