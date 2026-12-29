import { randomUUID } from 'node:crypto'
import { createSupportConsent } from './support-consent.mjs'
import { createSupportEvidence } from './support-evidence.mjs'
import { createSupportScope } from './support-scope.mjs'
import { fail } from './validation.mjs'

function stopStatus(stop) {
  return { id: stop.id, state: stop.state }
}

// A database reopen can retain the same live clock. A new process cannot.
const epochs = new WeakMap()
// Retain observations outside SQLite until COMMIT. Epochs are random and never
// shared between databases. A process restart loses the live source as well.
const uncommitted = new Map()
const maxPendingStores = 1024
const monotonicMilliseconds = () => Number(process.hrtime.bigint() / 1_000_000n)

function validTime(value) {
  return Number.isSafeInteger(value) && value >= 0 && value <= Number.MAX_SAFE_INTEGER - 60_000
}

export function createSyntheticSupport({
  db, organizationId, generation, sessions, now = Date.now, monotonicNow = monotonicMilliseconds,
}) {
  const scope = createSupportScope({ organizationId, generation, sessions })
  const evidence = createSupportEvidence(db, organizationId, generation, scope.sessions)
  const clock = () => {
    const saved = evidence.readClock()
    if (!saved?.epoch) fail(503, 'clock-unavailable')
    const pending = uncommitted.get(saved.epoch)
    // Never evict an unresolved floor. At capacity only retries may sample time.
    if (!pending && uncommitted.size >= maxPendingStores) fail(503, 'clock-unavailable')
    let wall, tick
    try { tick = monotonicNow() } catch { tick = NaN }
    try { wall = now() } catch { wall = NaN }
    const previous = pending ?? saved
    if (!validTime(previous?.wall) || !validTime(previous.anchor) || previous.anchor > previous.effective ||
        !validTime(previous.effective) || previous.effective < previous.wall || !validTime(previous.tick)) {
      fail(503, 'clock-unavailable')
    }
    if (!epochs.has(monotonicNow)) epochs.set(monotonicNow, randomUUID())
    const source = epochs.get(monotonicNow)
    const live = previous.epoch.startsWith(source + ':')
    const rollback = validTime(wall) && wall < previous.wall
    const validTick = validTime(tick) && (!live || tick >= previous.tick)
    const floor = validTime(wall) ? Math.max(wall, previous.wall) : previous.wall
    const elapsed = live && validTick ? tick - previous.tick : 0
    const candidate = Math.max(floor, previous.effective, previous.anchor + elapsed)
    const unavailable = !validTime(wall) || !validTick || !validTime(candidate)
    // Rotate even on a rejected observation. Recovery must not revive old proofs.
    // A bare epoch preserves the wall floor without anchoring a new source at tick zero.
    const epoch = live && !pending && !rollback && !unavailable
      ? previous.epoch : (live || validTick ? source + ':' : '') + randomUUID()
    const effective = validTime(candidate) ? candidate : Number.MAX_SAFE_INTEGER - 60_000
    // Wall samples during a tick outage may raise the floor but cannot date the last good tick.
    const anchor = validTick ? effective : previous.anchor
    const observed = { wall: floor, effective, anchor, tick: validTick ? tick : (live ? previous.tick : 0), epoch }
    uncommitted.set(saved.epoch, observed)
    evidence.saveClock(observed, () => uncommitted.delete(saved.epoch))
    return { wall, effective, epoch, rollback, unavailable }
  }

  function updateStop(operator, sessionId, stopId, update) {
    return evidence.transact(() => {
      const session = scope.requireOperator(operator, sessionId)
      const state = evidence.readSession(session.id)
      if (!state.stop || state.stop.id !== stopId) fail(404, 'not-found')
      update(state.stop)
      evidence.saveSession(session.id, state)
      return stopStatus(state.stop)
    })
  }

  return {
    ...createSupportConsent({ scope, evidence, clock, organizationId, generation }),
    listSessions(operator, query) {
      return evidence.transact(() => scope.list(operator, query).map(({ id, siteId, transport }) => {
        const { stop } = evidence.readSession(id)
        return { id, siteId, transport, state: stop?.state ?? 'active' }
      }))
    },
    canReconnect(operator, sessionId) {
      return evidence.transact(() => {
        const session = scope.requireOperator(operator, sessionId)
        return evidence.readSession(session.id).stop === null
      })
    },
    requestStop(operator, sessionId) {
      return evidence.transact(() => {
        const session = scope.requireOperator(operator, sessionId)
        const state = evidence.readSession(session.id)
        if (state.stop === null) {
          state.stop = { id: randomUUID(), state: 'pending', receipt: null }
          evidence.saveSession(session.id, state)
        }
        return stopStatus(state.stop)
      })
    },
    markUnreached(operator, sessionId, stopId) {
      return updateStop(operator, sessionId, stopId, stop => {
        if (stop.state !== 'terminated') stop.state = 'unreached'
      })
    },
    hostActivity(host, sessionId) {
      return evidence.transact(() => {
        const session = scope.requireHost(host, sessionId)
        const { input, transfer } = evidence.readSession(session.id)
        return { input, transfer }
      })
    },
    receiveStop(host, sessionId, stopId) {
      return evidence.transact(() => {
        const session = scope.requireHost(host, sessionId)
        const state = evidence.readSession(session.id)
        if (!state.stop || state.stop.id !== stopId) fail(404, 'not-found')
        if (state.stop.receipt === null) {
          state.input = false
          state.transfer = false
          state.stop.receipt = randomUUID()
          evidence.saveSession(session.id, state)
        }
        return { stopId, receipt: state.stop.receipt }
      })
    },
    confirmStop(operator, sessionId, reply) {
      return updateStop(operator, sessionId, reply?.stopId, stop => {
        if (stop.receipt === null || stop.receipt !== reply.receipt) fail(409, 'unverified-stop')
        stop.state = 'terminated'
      })
    },
  }
}
