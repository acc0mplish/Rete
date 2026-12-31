import { createHash, randomUUID } from 'node:crypto'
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

function sessionKey(cookie) {
  return createHash('sha256').update(cookie).digest('hex')
}

export function createSessionRecovery({
  directory, clock, authenticate, recoveryAudit, recoveryProvider,
}) {
  const providerConfigured = recoveryProvider !== undefined
  if (providerConfigured && typeof recoveryProvider?.send !== 'function') {
    fail(400, 'invalid-recovery-provider')
  }
  const pending = new Map()
  const statuses = new Map()
  let order = 0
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

  function writeStatus(key, seq, state, expiresAt, role, targetId) {
    const existing = statuses.get(key)
    if (existing && existing.seq > seq) return
    if (existing) statuses.delete(key)
    statuses.set(key, Object.freeze({ seq, state, expiresAt, role, targetId }))
    while (statuses.size > capacity) {
      const oldest = statuses.keys().next().value
      statuses.delete(oldest)
    }
  }

  function readStatus(req) {
    const cookie = sessionCookie(req)
    const login = liveLogin(cookie)
    if (login?.mfa !== true) deny()
    const { issuer, subject } = login
    if (typeof issuer !== 'string' || issuer.trim().length === 0 ||
        typeof subject !== 'string' || subject.trim().length === 0) deny()
    checkReentry()
    const roster = directorySnapshot(directory.list())
    checkReentry()
    const resolved = directory.resolve({ issuer, subject })
    if (!resolved) deny()
    const actor = principalSnapshot(resolved)
    if (actor.issuer !== issuer || actor.subject !== subject ||
        !samePrincipal(actor, roster.get(actor.id))) deny()
    const record = statuses.get(sessionKey(cookie))
    if (!record) return Object.freeze({ state: 'none' })
    const target = roster.get(record.targetId)
    if (!target) deny()
    let now
    try {
      now = clock()
    } catch {
      deny()
    }
    if (!Number.isSafeInteger(now) || now <= 0) deny()
    if (record.role === 'target') {
      if (target.issuer !== issuer || target.subject !== subject) deny()
    } else {
      if (record.role !== 'requester' && record.role !== 'reviewer') deny()
      if (identityKey(actor) === identityKey(target) ||
          !canManage(actor, target, now)) deny()
    }
    if (!['confirmed', 'cancelled'].includes(record.state) && now >= record.expiresAt) {
      return Object.freeze({ state: 'expired' })
    }
    return Object.freeze({ state: record.state })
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
        requesterKey: entry.requesterKey, reviewerKey: entry.reviewerKey, seq: entry.seq,
      }))
      writeStatus(entry.requesterKey, entry.seq, 'delivered', entry.ticket.expiresAt, 'requester', entry.ticket.targetId)
      if (entry.reviewerKey) {
        writeStatus(entry.reviewerKey, entry.seq, 'delivered', entry.ticket.expiresAt, 'reviewer', entry.ticket.targetId)
      }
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
      writeStatus(entry.requesterKey, entry.seq, 'confirmed', entry.ticket.expiresAt, 'requester', entry.ticket.targetId)
      if (entry.reviewerKey) {
        writeStatus(entry.reviewerKey, entry.seq, 'confirmed', entry.ticket.expiresAt, 'reviewer', entry.ticket.targetId)
      }
      writeStatus(sessionKey(cookie), entry.seq, 'confirmed', entry.ticket.expiresAt, 'target', entry.ticket.targetId)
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
        const seq = ++order
        const requesterKey = sessionKey(cookie)
        pending.set(handle, Object.freeze({ cookie, ticket, approved: false, requesterKey, seq }))
        writeStatus(requesterKey, seq, 'pending', expiresAt, 'requester', ticket.targetId)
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
        const reviewerKey = sessionKey(cookie)
        pending.set(approvedHandle, Object.freeze({ ...entry, ticket, approved: true, reviewerKey }))
        writeStatus(entry.requesterKey, entry.seq, 'approved', ticket.expiresAt, 'requester', ticket.targetId)
        writeStatus(reviewerKey, entry.seq, 'approved', ticket.expiresAt, 'reviewer', ticket.targetId)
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
        writeStatus(entry.requesterKey, entry.seq, 'cancelled', entry.ticket.expiresAt, 'requester', entry.ticket.targetId)
        if (entry.reviewerKey) {
          writeStatus(entry.reviewerKey, entry.seq, 'cancelled', entry.ticket.expiresAt, 'reviewer', entry.ticket.targetId)
        }
      })
    },
    status(req) {
      return operation(() => readStatus(req))
    },
    ...(providerConfigured && { deliver, confirm }),
  })
}
