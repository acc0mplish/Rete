import { fail, isDeviceId } from '../registry/validation.mjs'
import {
  canManage, deny, directorySnapshot, identityKey, nonblank, principalSnapshot, sameGeneration,
  samePrincipal,
} from './recovery-guards.mjs'

export { canRetireAdministrator } from './recovery-guards.mjs'

const lifetime = 600_000

export function createRecoveryReview({ directory, clock, authenticate, recordAudit } = {}) {
  if (typeof directory?.resolve !== 'function' || typeof directory?.list !== 'function' ||
      ![clock, authenticate, recordAudit].every(callback => typeof callback === 'function')) deny()
  const resolve = directory.resolve.bind(directory)
  const list = directory.list.bind(directory)
  const requests = new WeakMap()
  const approvals = new WeakMap()
  let organizationId
  let lastTime = 0
  let busy = false
  let reentered = false

  function operation(run) {
    if (busy) {
      reentered = true
      deny()
    }
    busy = true
    reentered = false
    try {
      return run()
    } finally {
      busy = false
    }
  }

  function call(callback, ...args) {
    let result
    try {
      result = callback(...args)
    } catch {
      deny()
    }
    if (reentered || typeof result?.then === 'function') deny()
    return result
  }

  function time(state) {
    const now = call(clock)
    if (!Number.isSafeInteger(now) || now <= 0 || now < lastTime) deny()
    lastTime = now
    if (state && now - state.requestedAt >= lifetime) deny()
    return now
  }

  function authenticateActor(ref) {
    const session = call(authenticate, ref)
    const { issuer, subject, mfa } = session ?? {}
    if (mfa !== true || !nonblank(issuer) || !nonblank(subject)) deny()
    const actor = principalSnapshot(call(resolve, Object.freeze({ issuer, subject })))
    if (actor.issuer !== issuer || actor.subject !== subject) deny()
    return actor
  }

  function validate(state, reviewerRef, withReviewer = false) {
    time(state)
    const requester = authenticateActor(state.requesterRef)
    const reviewer = withReviewer ? authenticateActor(reviewerRef) : undefined
    const now = time(state)
    const roster = directorySnapshot(call(list))
    const target = roster.get(state.targetId)
    if (!target || (organizationId !== undefined && target.organizationId !== organizationId) ||
        !samePrincipal(requester, roster.get(requester.id)) ||
        !canManage(requester, target, now) ||
        (state.requester && !sameGeneration(state.requester, requester)) ||
        (state.target && !sameGeneration(state.target, target))) deny()
    if (reviewer && (!samePrincipal(reviewer, roster.get(reviewer.id)) ||
        !canManage(reviewer, target, now) || identityKey(reviewer) === identityKey(requester) ||
        identityKey(reviewer) === identityKey(target) ||
        (state.reviewer && !sameGeneration(state.reviewer, reviewer)))) deny()
    return { requester, target, reviewer, now }
  }

  function request(requesterRef, targetId, reason) {
    return operation(() => {
      if (!isDeviceId(targetId) || typeof reason !== 'string' || reason.length > 256 ||
          !nonblank(reason)) fail(400, 'invalid-recovery-request')
      const requestedAt = time()
      if (!Number.isSafeInteger(requestedAt + lifetime)) deny()
      const state = { requesterRef, targetId, requestedAt }
      const { requester, target } = validate(state)
      organizationId = target.organizationId
      const ticket = Object.freeze({
        organizationId: target.organizationId, targetId, requestedAt,
        expiresAt: requestedAt + lifetime,
      })
      requests.set(ticket, { ...state, requester, target })
      return ticket
    })
  }

  function approve(ticket, reviewerRef) {
    return operation(() => {
      const state = requests.get(ticket)
      if (!state) deny()
      const { requester, target, reviewer, now } = validate(state, reviewerRef, true)
      requests.delete(ticket)
      const approved = Object.freeze({ ...ticket, approvedAt: now })
      approvals.set(approved, { ...state, requester, target, reviewerRef, reviewer })
      return approved
    })
  }

  function cancel(ticket, requesterRef) {
    return operation(() => {
      const state = requests.get(ticket) ?? approvals.get(ticket)
      if (!state || !sameGeneration(state.requester, authenticateActor(requesterRef))) deny()
      validate(state)
      requests.delete(ticket)
      approvals.delete(ticket)
    })
  }

  function finish(approved) {
    return operation(() => {
      const state = approvals.get(approved)
      if (!state) deny()
      approvals.delete(approved)
      const { now, requester, target, reviewer } = validate(state, state.reviewerRef, true)
      const audit = Object.freeze({
        action: 'recovery-reviewed', organizationId: state.target.organizationId,
        targetId: state.targetId, requesterId: state.requester.id, reviewerId: state.reviewer.id,
        checkedAt: now,
      })
      if (call(recordAudit, audit) === false) deny()
      validate({ ...state, requester, target, reviewer }, state.reviewerRef, true)
      return Object.freeze({ ...approved, checkedAt: now, advisory: true })
    })
  }

  return Object.freeze({ request, approve, finish, cancel })
}
