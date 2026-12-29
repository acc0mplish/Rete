import { createHash, randomUUID } from 'node:crypto'
import { fail, isDeviceId } from './validation.mjs'

const lifetime = 60_000

// Bind a bounded, flat map of synthetic parameters without storing its values.
function parameterHash(parameters) {
  if (!parameters || ![Object.prototype, null].includes(Object.getPrototypeOf(parameters))) {
    fail(400, 'invalid-parameters')
  }
  const keys = Reflect.ownKeys(parameters)
  if (keys.length > 32 || !keys.every(isDeviceId)) fail(400, 'invalid-parameters')
  const entries = keys.sort().map(key => {
    const descriptor = Object.getOwnPropertyDescriptor(parameters, key)
    const value = descriptor.value
    if (!Object.hasOwn(descriptor, 'value') ||
        !(value === null || typeof value === 'boolean' || Number.isSafeInteger(value) ||
          (typeof value === 'string' && value.length <= 256))) fail(400, 'invalid-parameters')
    return [key, value]
  })
  return createHash('sha256').update(JSON.stringify(entries)).digest('hex')
}

export function createSupportConsent({ scope, evidence, clock, organizationId, generation }) {
  function bind(session, action) {
    const operation = action && Object.getOwnPropertyDescriptor(action, 'operation')?.value
    if (!action || action.userId !== session.userId || action.hostId !== session.hostId ||
        !isDeviceId(operation) || !session.grant.operations.includes(operation)) fail(403, 'action-out-of-scope')
    return {
      organizationId, generation, userId: session.userId, hostId: session.hostId,
      sessionId: session.id, grantId: session.grant.id, operation,
      parameters: parameterHash(action.parameters),
    }
  }

  // Return conflicts through COMMIT so a rejected attempt still advances the clock floor.
  function transactConsent(operation) {
    const result = evidence.transact(operation)
    if (result?.error) throw result.error
    if (result === 'clock-unavailable') fail(503, result)
    if (typeof result === 'string') fail(409, result)
    return result
  }

  function conflict(session, request, now) {
    if (request.state === 'denied') fail(409, 'host-denied')
    if (request.state === 'consumed') fail(409, 'consent-consumed')
    now ??= clock()
    if (now.unavailable) return 'clock-unavailable'
    if (now.rollback || request.epoch !== now.epoch || now.wall < request.issuedAt ||
        now.effective >= request.expiresAt || now.effective >= session.grant.expiresAt) return 'consent-expired'
    if (evidence.readSession(session.id).stop !== null) return 'session-stopping'
  }

  return {
    requestConsent(operator, sessionId, action) {
      return transactConsent(() => {
        const session = scope.requireOperator(operator, sessionId)
        const binding = bind(session, action)
        const now = clock()
        if (now.unavailable) return 'clock-unavailable'
        const { wall: issuedAt, epoch } = now
        const expiresAt = Math.min(issuedAt + lifetime, session.grant.expiresAt)
        const request = { binding, issuedAt, expiresAt, epoch }
        const error = conflict(session, request, now)
        if (error) return error
        const id = randomUUID()
        return evidence.insertConsent(id, request) ?? { id, expiresAt }
      })
    },
    decideConsent(host, sessionId, requestId, action, decision) {
      return transactConsent(() => {
        const session = scope.requireHost(host, sessionId)
        const request = evidence.readConsent(requestId)
        if (JSON.stringify(request.binding) !== JSON.stringify(bind(session, action))) fail(404, 'not-found')
        if (decision !== 'approve' && decision !== 'deny') fail(400, 'invalid-decision')
        if (decision === 'deny' && request.state === 'denied') return { state: 'denied' }
        // Record a veto even if approval has become unusable due to time or stop.
        if (decision === 'deny' && request.state !== 'consumed') {
          return evidence.saveConsent(requestId, 'denied') ?? { state: 'denied' }
        }
        const error = conflict(session, request)
        if (error) return error
        return evidence.saveConsent(requestId, 'approved') ?? { state: 'approved' }
      })
    },
    consumeConsent(operator, sessionId, requestId, action) {
      return transactConsent(() => {
        const session = scope.requireOperator(operator, sessionId)
        const request = evidence.readConsent(requestId)
        if (JSON.stringify(request.binding) !== JSON.stringify(bind(session, action))) fail(404, 'not-found')
        const error = conflict(session, request)
        if (error) return error
        if (request.state !== 'approved') return 'consent-pending'
        return evidence.saveConsent(requestId, 'consumed') ?? { state: 'consumed' }
      })
    },
  }
}
