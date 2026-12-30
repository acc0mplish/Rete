import { randomUUID } from 'node:crypto'
import { fail } from './validation.mjs'

export function createHostOwner({ evidence, read, generation, organizationId, channel }) {
  function change(session, update) {
    return evidence.transact(() => {
      const state = read(session)
      if (state.independentHost !== true) fail(409, 'wrong-host-mode')
      const result = update(state)
      evidence.saveSession(session.id, state)
      return result
    })
  }

  function claim(session) {
    return change(session, state => {
      if (state.stop?.state === 'terminated') fail(409, 'session-stopping')
      if (state.hostOwner !== undefined) fail(409, 'host-unavailable')
      const binding = { organizationId, generation, sessionId: session.id, instance: randomUUID() }
      state.hostOwner = binding
      return binding
    })
  }

  function begin(session, peer, stopId) {
    return change(session, state => {
      if (state.stop?.id !== stopId || state.hostOwner?.instance !== peer.instance ||
          channel.peer(session.id) !== peer || !peer.live()) fail(409, 'host-unavailable')
      state.hostOwner.attempt = randomUUID()
      return state.hostOwner.attempt
    })
  }

  function release(session, peer, exit) {
    if (exit.event !== 'exit' || exit.code !== 0 || exit.signal !== null || !peer.releaseReceipt()) return
    change(session, state => {
      if (state.hostOwner?.instance !== peer.instance) fail(409, 'host-unavailable')
      channel.cleanup(session.id, 'grant')
      state.hostRelease = { ...state.hostOwner, release: peer.releaseReceipt() }
      delete state.hostOwner
    })
  }

  return { claim, begin, release }
}

export function matchesOwner(owner, reply, sessionId) {
  return owner?.instance === reply.instance && owner?.sessionId === sessionId &&
    reply.sessionId === sessionId && owner.generation === reply.generation &&
    owner.organizationId === reply.organizationId && owner.attempt === reply.attempt
}
