import { createHostOwner } from './support-host-owner.mjs'
import { launchSupportHost } from './support-host-bridge.mjs'
import { fail } from './validation.mjs'

export function createSupportHostLifecycle({ api, settleIndependent, channel, scope, evidence, read, generation, organizationId }) {
  const owner = createHostOwner({ evidence, read, generation, organizationId, channel })
  for (const session of scope.sessions) {
    channel.peer(session.id)?.onRelease(owner.release.bind(null, session))
  }
  function requireFixture(host, sessionId) {
    return evidence.transact(() => {
      const session = scope.requireHost(host, sessionId)
      if (read(session).independentHost !== true) fail(409, 'wrong-host-mode')
      return session
    })
  }

  return {
    connectHostFixture(host, sessionId) {
      const session = requireFixture(host, sessionId)
      const current = channel.peer(sessionId)
      if (current?.live()) return current.close
      if (current && !current.exited()) fail(409, 'host-unavailable')
      const peer = launchSupportHost(owner.claim(session))
      peer.onRelease(owner.release.bind(null, session))
      channel.bindPeer(sessionId, peer)
      return peer.close
    },
    closeHostFixture(host, sessionId) {
      requireFixture(host, sessionId)
      return channel.peer(sessionId)?.close()
    },
    deliverHostFrame(host, sessionId, kind) {
      requireFixture(host, sessionId)
      const peer = channel.peer(sessionId)
      if (!peer) fail(409, 'host-unavailable')
      peer.requireSample(kind)
      return channel.takeFrame(host, sessionId, kind, true, frame => {
        peer.sample(kind, frame)
        return true
      })
    },
    async settleHostStop(operator, host, sessionId, stopId, { timeoutMs = 2000 } = {}) {
      if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 5000) fail(400, 'invalid-timeout')
      const session = requireFixture(host, sessionId)
      const current = api.operatorTermination(operator, sessionId)
      if (!current || current.stopId !== stopId) fail(404, 'not-found')
      if (current.state === 'terminated') return { id: stopId, state: current.state }
      const peer = channel.peer(sessionId)
      const reply = peer?.live() && await peer.stop(stopId, timeoutMs, () => owner.begin(session, peer, stopId))
      const verifyLive = () => channel.peer(sessionId) === peer && peer.live()
      if (reply && verifyLive()) {
        return {
          ...settleIndependent(operator, host, sessionId, reply, verifyLive),
          discarded: reply.discarded,
        }
      }
      requireFixture(host, sessionId)
      return api.markUnreached(operator, sessionId, stopId)
    },
  }
}
