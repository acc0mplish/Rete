import { matchesOwner } from './support-host-owner.mjs'
import { randomUUID } from 'node:crypto'
import { fail } from './validation.mjs'

const components = ['input', 'transfer', 'grant']
const stopStatus = stop => ({ id: stop.id, state: stop.state })

function confirmed(state, component) {
  const receipt = state.stop?.effects?.[component]
  return typeof receipt === 'string' && receipt.length > 0 &&
    (component === 'grant' ? state.grantRevoked === true : state[component] === false)
}

function cleanupStatus(state) {
  const { stop } = state
  const cleanup = Object.fromEntries(components.map(component => [
    component, confirmed(state, component) ? 'confirmed' : 'pending',
  ]))
  const complete = components.every(component => cleanup[component] === 'confirmed') && !!stop.receipt
  const terminated = complete && stop.state === 'terminated'
  const reason = terminated ? 'confirmed' : complete ? 'awaiting-receipt' :
    stop.state === 'unreached' ? 'host-unavailable' :
      Object.values(cleanup).includes('confirmed') ? 'cleanup-incomplete' : 'awaiting-host'
  return { state: terminated ? 'terminated' : stop.state === 'unreached' ? 'unreached' : 'pending', reason, cleanup }
}

export function createSupportTermination({ scope, evidence, read, cleanup }) {
  function projectStop(actor, requireSession, sessionId) {
    return evidence.transact(() => {
      const session = requireSession(actor, sessionId)
      const { id, siteId, transport } = session
      const state = read(session)
      return state.stop ? { id, siteId, transport, stopId: state.stop.id, ...cleanupStatus(state) } : null
    })
  }

  function withStop(actor, requireSession, sessionId, stopId, update) {
    return evidence.transact(() => {
      const session = requireSession(actor, sessionId)
      const state = read(session)
      if (!state.stop || state.stop.id !== stopId) fail(404, 'not-found')
      const before = JSON.stringify(state)
      const result = update(state, state.stop)
      if (JSON.stringify(state) !== before) evidence.saveSession(session.id, state)
      return result
    })
  }

  const api = {
    listSessions(operator, query) {
      return evidence.transact(() => scope.list(operator, query).map(session => {
        const { id, siteId, transport } = session
        const state = read(session)
        return { id, siteId, transport, ...(state.stop ? cleanupStatus(state) : { state: 'active' }) }
      }))
    },
    operatorTermination(operator, sessionId) {
      return projectStop(operator, scope.requireOperator, sessionId)
    },
    hostTermination(host, sessionId) {
      return projectStop(host, scope.requireHost, sessionId)
    },
    canReconnect(operator, sessionId) {
      return evidence.transact(() => read(scope.requireOperator(operator, sessionId)).stop === null)
    },
    requestStop(operator, sessionId) {
      return evidence.transact(() => {
        const session = scope.requireOperator(operator, sessionId)
        const state = read(session)
        if (state.stop === null) {
          state.stop = { id: randomUUID(), state: 'pending', receipt: null, effects: {} }
          evidence.saveSession(session.id, state)
        }
        return { id: state.stop.id, state: cleanupStatus(state).state }
      })
    },
    markUnreached(operator, sessionId, stopId) {
      return withStop(operator, scope.requireOperator, sessionId, stopId, (state, stop) => {
        if (cleanupStatus(state).state !== 'terminated') stop.state = 'unreached'
        return stopStatus(stop)
      })
    },
    hostActivity(host, sessionId) {
      return evidence.transact(() => {
        const { input, transfer } = read(scope.requireHost(host, sessionId))
        return { input, transfer }
      })
    },
    receiveStop(host, sessionId, stopId, component) {
      return withStop(host, scope.requireHost, sessionId, stopId, (state, stop) => {
        if (component !== undefined && !components.includes(component)) fail(400, 'invalid-component')
        if (state.independentHost === true) fail(409, 'independent-host-required')
        return recordCleanup(sessionId, stopId, state, stop, component)
      })
    },
    confirmStop(operator, sessionId, reply) {
      return withStop(operator, scope.requireOperator, sessionId, reply?.stopId, (state, stop) => {
        if (state.independentHost === true) fail(409, 'independent-host-required')
        if (!stop.receipt || stop.receipt !== reply.receipt ||
            !components.every(component => confirmed(state, component))) fail(409, 'unverified-stop')
        stop.state = 'terminated'
        return stopStatus(stop)
      })
    },
  }

  function recordCleanup(sessionId, stopId, state, stop, component) {
    // Legacy receipts lack component evidence and must be reissued after a scoped host read.
    if (!stop.effects) {
      stop.effects = {}
      stop.receipt = null
      if (stop.state === 'terminated') stop.state = 'pending'
    }
    for (const effect of component === undefined ? components : [component]) {
      if (confirmed(state, effect)) continue
      if (Object.hasOwn(stop.effects, effect)) fail(503, 'evidence-unavailable')
      cleanup(sessionId, effect)
      if (effect === 'grant') state.grantRevoked = true
      else state[effect] = false
      stop.effects[effect] = randomUUID()
    }
    if (components.every(effect => confirmed(state, effect))) stop.receipt ??= randomUUID()
    else if (component !== undefined) stop.state = 'pending'
    return { stopId, receipt: stop.receipt }
  }

  function settleIndependent(operator, host, sessionId, reply, verifyLive) {
    return withStop(operator, scope.requireOperator, sessionId, reply.stopId, (state, stop) => {
      scope.requireHost(host, sessionId)
      if (state.independentHost !== true || !verifyLive() ||
          !matchesOwner(state.hostOwner, reply, sessionId)) fail(409, 'unverified-stop')
      stop.hostReceipt = { ...state.hostOwner, stopId: stop.id }
      recordCleanup(sessionId, reply.stopId, state, stop)
      stop.receipt = reply.attempt
      stop.state = 'terminated'
      return stopStatus(stop)
    })
  }

  return { api, settleIndependent }
}
