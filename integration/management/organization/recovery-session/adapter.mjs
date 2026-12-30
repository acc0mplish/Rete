import { randomUUID } from 'node:crypto'
import { types } from 'node:util'
import { fail } from '../../registry/validation.mjs'
import { createRecoveryReview } from '../recovery.mjs'
import { canManage, deny, directorySnapshot, identityKey, principalSnapshot, samePrincipal } from '../recovery-guards.mjs'

const capacity = 256
const cookiePrefix = '__Host-rete-session='

function sessionCookie(req) {
  const header = req?.headers?.cookie
  if (req?.socket?.encrypted !== true || typeof header !== 'string') deny()
  const pairs = header.split(';').map(part => part.trim()).filter(part => part.startsWith(cookiePrefix))
  if (pairs.length !== 1 || !/^[A-Za-z0-9_-]{43}$/.test(pairs[0].slice(cookiePrefix.length))) deny()
  return pairs[0]
}

export function createSessionRecovery({
  directory, clock, authenticate, recoveryAudit, recoveryProvider,
}) {
  const providerConfigured = recoveryProvider !== undefined
  if (providerConfigured && typeof recoveryProvider?.send !== 'function') {
    fail(400, 'invalid-recovery-provider')
  }
  const pending = new Map()
  let busy = false
  let reentered = false
  let suspended = false

  function checkReentry() {
    if (reentered) deny()
  }

  function operation(run) {
    if (busy) {
      if (!suspended) reentered = true
      deny()
    }
    busy = true
    reentered = false
    try {
      return run()
    } catch (error) {
      if (!reentered && error?.code === 'invalid-recovery-request') fail(400, 'invalid-recovery-request')
      deny()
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
    } catch (error) {
      if (!reentered && error?.code === 'invalid-recovery-request') fail(400, 'invalid-recovery-request')
      deny()
    } finally {
      busy = false
    }
  }

  function liveLogin(cookie) {
    return authenticate({ headers: { cookie }, socket: { encrypted: true } })
  }

  const review = createRecoveryReview({
    directory, clock, authenticate: liveLogin,
    recordAudit(event) {
      checkReentry()
      const result = recoveryAudit(event)
      if (types.isPromise(result)) Promise.prototype.then.call(result, undefined, () => {})
      checkReentry()
      return result === true
    },
    ...(providerConfigured && { recoveryProvider }),
  })

  function requireEligibleReviewer(cookie, ticket) {
    const login = liveLogin(cookie)
    if (!login?.mfa) deny()
    const roster = directorySnapshot(directory.list())
    const target = roster.get(ticket.targetId)
    const requester = directory.resolve({ issuer: login.issuer, subject: login.subject })
    if (!requester || !target || identityKey(requester) === identityKey(target)) deny()
    const eligible = [...roster.values()].some(candidate => {
      if (candidate.id === requester.id || candidate.id === target.id ||
          !canManage(candidate, target, ticket.requestedAt)) return false
      const { issuer, subject } = candidate
      const bound = directory.resolve({ issuer, subject })
      return bound && samePrincipal(candidate, principalSnapshot(bound))
    })
    if (!eligible) deny()
  }

  function requireTargetSession(cookie, targetId) {
    const login = liveLogin(cookie)
    if (typeof login?.issuer !== 'string' || login.issuer.trim().length === 0 ||
        typeof login?.subject !== 'string' || login.subject.trim().length === 0) deny()
    checkReentry()
    const roster = directorySnapshot(directory.list())
    checkReentry()
    const target = roster.get(targetId)
    if (!target || target.issuer !== login.issuer || target.subject !== login.subject) deny()
  }

  function lookup(handle, approved) {
    const entry = pending.get(handle)
    if (!entry || (approved !== undefined && entry.approved !== approved)) deny()
    return entry
  }

  async function deliver(req, approvedHandle) {
    return operationAsync(async () => {
      if (!providerConfigured) deny()
      const cookie = sessionCookie(req)
      const entry = lookup(approvedHandle, true)
      if (entry.confirmation || cookie !== entry.cookie) deny()
      checkReentry()
      pending.delete(approvedHandle)
      checkReentry()
      const delivery = review.deliver(entry.ticket)
      suspended = true
      let token
      try {
        token = await delivery
      } finally {
        suspended = false
      }
      checkReentry()
      pending.set(token.handle, Object.freeze({
        cookie: entry.cookie, ticket: entry.ticket, approved: true, confirmation: true, token,
      }))
      checkReentry()
      return token
    })
  }

  function confirm(req, confirmationHandle) {
    return operation(() => {
      if (!providerConfigured) deny()
      const cookie = sessionCookie(req)
      const entry = lookup(confirmationHandle, true)
      if (!entry.confirmation) deny()
      requireTargetSession(cookie, entry.ticket.targetId)
      pending.delete(confirmationHandle)
      checkReentry()
      const result = review.confirm(entry.token, cookie)
      checkReentry()
      return result
    })
  }

  return Object.freeze({
    request(req, targetId, reason) {
      return operation(() => {
        const cookie = sessionCookie(req)
        const ticket = review.request(cookie, targetId, reason)
        requireEligibleReviewer(cookie, ticket)
        checkReentry()
        const { requestedAt, expiresAt } = ticket
        for (const [key, entry] of pending) {
          if (entry.ticket.expiresAt <= requestedAt) pending.delete(key)
        }
        if (pending.size >= capacity) deny()
        const handle = randomUUID()
        pending.set(handle, Object.freeze({ cookie, ticket, approved: false }))
        return Object.freeze({ handle, requestedAt, expiresAt })
      })
    },
    approve(req, handle) {
      return operation(() => {
        const cookie = sessionCookie(req)
        const entry = lookup(handle, false)
        checkReentry()
        const ticket = review.approve(entry.ticket, cookie)
        pending.delete(handle)
        checkReentry()
        const approvedHandle = randomUUID()
        pending.set(approvedHandle, Object.freeze({ ...entry, ticket, approved: true }))
        return Object.freeze({ handle: approvedHandle, approvedAt: ticket.approvedAt, expiresAt: ticket.expiresAt })
      })
    },
    finish(req, handle) {
      return operation(() => {
        const cookie = sessionCookie(req)
        const entry = lookup(handle, true)
        if (entry.confirmation || cookie !== entry.cookie) deny()
        checkReentry()
        pending.delete(handle)
        const { checkedAt } = review.finish(entry.ticket)
        checkReentry()
        return Object.freeze({ advisory: true, checkedAt })
      })
    },
    cancel(req, handle) {
      return operation(() => {
        const cookie = sessionCookie(req)
        const entry = lookup(handle)
        if (cookie !== entry.cookie) deny()
        checkReentry()
        review.cancel(entry.ticket, cookie)
        pending.delete(handle)
        checkReentry()
      })
    },
    ...(providerConfigured && { deliver, confirm }),
  })
}
