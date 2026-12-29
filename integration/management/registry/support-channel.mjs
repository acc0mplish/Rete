import { statSync } from 'node:fs'
import { MessageChannel, receiveMessageOnPort } from 'node:worker_threads'
import { fail } from './validation.mjs'

const memoryChannels = new WeakMap()
const fileChannels = new Map()
const frames = Object.freeze({ input: [1, 0], transfer: [82, 101, 116, 101] })
const deliveryWindow = 1000

export function createSupportChannel({ db, scope, evidence, clock, read, consent, organizationId, generation }) {
  const path = db.prepare('PRAGMA database_list').all().find(row => row.name === 'main')?.file
  if (typeof path !== 'string') fail(503, 'channel-storage-unavailable')
  let identity
  if (path) {
    const file = statSync(path, { bigint: true })
    if (!file.isFile() || !file.ino) fail(503, 'channel-storage-unavailable')
    identity = [file.dev, file.ino, file.birthtimeNs].map(String)
  }
  if (!path && !memoryChannels.has(db)) memoryChannels.set(db, new Map())
  const channels = path ? fileChannels : memoryChannels.get(db)
  const key = (sessionId, kind) => JSON.stringify([identity, organizationId, generation, sessionId, kind])

  function close(sessionId, kind) {
    const id = key(sessionId, kind)
    const channel = channels.get(id)
    if (!channel) return
    channels.delete(id)
    channel.sender.close()
    // At most one frame is queued. Discard it and close the delivery endpoint.
    receiveMessageOnPort(channel.receiver)
    channel.receiver.close()
  }

  function requireKind(kind) {
    if (typeof kind !== 'string' || !Object.hasOwn(frames, kind)) fail(400, 'invalid-component')
  }

  function active(session) {
    const state = read(session)
    if (state.stop !== null || state.grantRevoked) fail(409, 'session-stopping')
  }

  function use(actor, requireSession, sessionId, kind, apply) {
    requireKind(kind)
    const result = evidence.transact(() => {
      active(requireSession(actor, sessionId))
      const channel = channels.get(key(sessionId, kind))
      if (!channel) fail(409, 'channel-closed')
      const time = clock()
      if (time.unavailable) return 'clock-unavailable'
      if (time.rollback || time.epoch !== channel.epoch || time.effective >= channel.expiresAt) {
        close(sessionId, kind)
        return 'consent-expired'
      }
      if (channel.deadline !== null && time.effective >= channel.deadline) {
        close(sessionId, kind)
        return 'delivery-timeout'
      }
      return { channel, now: time.effective }
    })
    if (typeof result === 'string') fail(result === 'clock-unavailable' ? 503 : 409, result)
    return apply(result.channel, result.now)
  }

  return {
    cleanup(sessionId, effect) {
      for (const kind of effect === 'grant' ? Object.keys(frames) : [effect]) close(sessionId, kind)
    },
    api: {
      hostChannelActivity(host, sessionId) {
        return evidence.transact(() => {
          read(scope.requireHost(host, sessionId))
          return Object.fromEntries(Object.keys(frames).map(kind => {
            const channel = channels.get(key(sessionId, kind))
            return [kind, { open: !!channel, queued: !!channel && channel.deadline !== null }]
          }))
        })
      },
      openChannel(operator, sessionId, kind, approvalId) {
        requireKind(kind)
        const session = evidence.transact(() => {
          const session = scope.requireOperator(operator, sessionId)
          active(session)
          if (channels.has(key(sessionId, kind))) fail(409, 'channel-open')
          return session
        })
        const action = {
          userId: session.userId, hostId: session.hostId, operation: kind, parameters: {},
        }
        consent.consumeConsent(operator, sessionId, approvalId, action)
        const { epoch, expiresAt } = evidence.transact(() => evidence.readConsent(approvalId))
        const { port1: sender, port2: receiver } = new MessageChannel()
        sender.unref()
        receiver.unref()
        channels.set(key(sessionId, kind), { sender, receiver, epoch, expiresAt, deadline: null })
      },
      queueFrame(operator, sessionId, kind) {
        return use(operator, scope.requireOperator, sessionId, kind, (channel, now) => {
          if (channel.deadline !== null) fail(409, 'frame-pending')
          channel.sender.postMessage(Uint8Array.from(frames[kind]))
          channel.deadline = now + deliveryWindow
        })
      },
      receiveFrame(host, sessionId, kind) {
        return use(host, scope.requireHost, sessionId, kind, channel => {
          if (channel.deadline === null) return null
          const frame = receiveMessageOnPort(channel.receiver)
          if (!frame) return null
          channel.deadline = null
          return frame.message
        })
      },
    },
  }
}
