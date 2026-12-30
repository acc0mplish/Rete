import { randomUUID } from 'node:crypto'
import { fail, isDeviceId } from '../registry/validation.mjs'
import {
  canManage, current, deny, directorySnapshot, identityKey, nonblank, principalSnapshot,
  sameGeneration, samePrincipal,
} from './recovery-guards.mjs'

export { canRetireAdministrator } from './recovery-guards.mjs'

const lifetime = 600_000

export function createRecoveryReview({
  directory, clock, authenticate, recordAudit, recoveryProvider,
} = {}) {
  if (typeof directory?.resolve !== 'function' || typeof directory?.list !== 'function' ||
      ![clock, authenticate, recordAudit].every(callback => typeof callback === 'function')) deny()
  const resolve = directory.resolve.bind(directory)
  const list = directory.list.bind(directory)
  const requests = new WeakMap()
  const approvals = new WeakMap()
  const confirmations = new WeakMap()
  const providerConfigured = recoveryProvider !== undefined
  let organizationId
  let lastTime = 0
  let busy = false
  let reentered = false
  let suspended = false

  function operation(run) {
    if (busy) {
      if (!suspended) reentered = true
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

  async function operationAsync(run) {
    if (busy) {
      if (!suspended) reentered = true
      deny()
    }
    busy = true
    reentered = false
    try {
      return await run()
    } finally {
      busy = false
    }
  }

  function ensureLive() {
    if (reentered) deny()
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

  function deliverable({ requester, target, reviewer, now }) {
    if (target.role !== 'admin' || target.source !== 'oidc' || !current(target, now) ||
        identityKey(target) === identityKey(requester) ||
        identityKey(target) === identityKey(reviewer) ||
        identityKey(requester) === identityKey(reviewer)) deny()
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

  async function deliver(approved) {
    if (!providerConfigured || typeof recoveryProvider?.send !== 'function') deny()
    return operationAsync(async () => {
      const state = approvals.get(approved)
      if (!state) deny()
      approvals.delete(approved)
      const first = validate(state, state.reviewerRef, true)
      deliverable(first)
      const audit = Object.freeze({
        action: 'recovery-reviewed', organizationId: state.target.organizationId,
        targetId: state.targetId, requesterId: state.requester.id, reviewerId: state.reviewer.id,
        checkedAt: first.now,
      })
      if (call(recordAudit, audit) === false) deny()
      const reviewed = validate(state, state.reviewerRef, true)
      deliverable(reviewed)
      const expiresAt = approved.expiresAt
      if (!Number.isSafeInteger(expiresAt)) deny()
      ensureLive()
      const payload = Object.freeze({
        issuer: reviewed.target.issuer, subject: reviewed.target.subject, expiresAt,
      })
      let sent
      try {
        sent = recoveryProvider.send(payload)
      } catch {
        deny()
      }
      suspended = true
      try {
        sent = await sent
      } catch {
        deny()
      } finally {
        suspended = false
      }
      ensureLive()
      if (sent !== true) deny()
      const providerSucceededAt = time(state)
      ensureLive()
      const live = validate(state, state.reviewerRef, true)
      ensureLive()
      deliverable(live)
      const token = Object.freeze({ handle: randomUUID(), expiresAt })
      confirmations.set(token, {
        ...state, requester: live.requester, target: live.target, reviewer: live.reviewer,
        providerSucceededAt,
      })
      return token
    })
  }

  function confirm(token, targetRef) {
    return operation(() => {
      const saved = confirmations.get(token)
      if (!saved) deny()
      const session = call(authenticate, targetRef)
      const { issuer, subject, mfa, authTimeMs } = session ?? {}
      if (mfa !== true || !nonblank(issuer) || !nonblank(subject) ||
          issuer !== saved.target.issuer || subject !== saved.target.subject) deny()
      confirmations.delete(token)
      const first = validate(saved, saved.reviewerRef, true)
      deliverable(first)
      const actor = principalSnapshot(call(resolve, Object.freeze({ issuer, subject })))
      if (!samePrincipal(actor, first.target)) deny()
      if (!Number.isSafeInteger(authTimeMs) || authTimeMs <= saved.providerSucceededAt ||
          authTimeMs > first.now) deny()
      const audit = Object.freeze({
        action: 'recovery-access-confirmed', organizationId: saved.target.organizationId,
        targetId: saved.targetId, requesterId: saved.requester.id, reviewerId: saved.reviewer.id,
        checkedAt: first.now,
      })
      if (call(recordAudit, audit) === false) deny()
      const second = validate(saved, saved.reviewerRef, true)
      deliverable(second)
      const fresh = call(authenticate, targetRef)
      const { issuer: freshIssuer, subject: freshSubject, mfa: freshMfa, authTimeMs: freshTime } = fresh ?? {}
      if (freshMfa !== true || freshIssuer !== issuer || freshSubject !== subject ||
          !Number.isSafeInteger(freshTime) || freshTime <= saved.providerSucceededAt ||
          freshTime > second.now) deny()
      const secondActor = principalSnapshot(call(resolve, Object.freeze({
        issuer: freshIssuer, subject: freshSubject,
      })))
      if (!samePrincipal(secondActor, second.target)) deny()
      return Object.freeze({ confirmed: true })
    })
  }

  const api = { request, approve, finish, cancel }
  if (providerConfigured) {
    api.deliver = deliver
    api.confirm = confirm
  }
  return Object.freeze(api)
}
