import { randomUUID } from 'node:crypto'
import { createSupportChannel } from './support-channel.mjs'
import { createSupportConsent } from './support-consent.mjs'
import { createSupportEvidence } from './support-evidence.mjs'
import { createSessionQualityRead } from './support-quality.mjs'
import { createSupportHostLifecycle } from './support-host-lifecycle.mjs'
import { createSupportScope } from './support-scope.mjs'
import { createSupportTermination } from './support-termination.mjs'
import { fail } from './validation.mjs'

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
  db, organizationId, generation, sessions, independentHost = false, now = Date.now, monotonicNow = monotonicMilliseconds, readQuality,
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

  const binding = db.prepare('SELECT binding FROM support_session WHERE generation = ? AND id = ?')
  const read = session => {
    if (binding.get(generation, session.id)?.binding !== JSON.stringify(session)) {
      fail(409, 'session-binding-changed')
    }
    return evidence.readSession(session.id)
  }
  if (independentHost === true) {
    evidence.transact(() => {
      for (const session of scope.sessions) {
        const state = read(session)
        if (state.independentHost === true) continue
        if (state.stop !== null) fail(409, 'session-stopping')
        state.independentHost = true
        evidence.saveSession(session.id, state)
      }
    })
  }
  const consent = createSupportConsent({ scope, evidence, clock, organizationId, generation })
  const channel = createSupportChannel({ db, scope, evidence, clock, read, consent, organizationId, generation })
  const { api, settleIndependent } = createSupportTermination({ scope, evidence, read, cleanup: channel.cleanup })
  const lifecycle = independentHost === true
    ? createSupportHostLifecycle({ api, settleIndependent, channel, scope, evidence, read, generation, organizationId })
    : {}
  return {
    readSessionQuality: createSessionQualityRead({ scope, evidence, clock, read, readQuality }),
    ...consent,
    ...channel.api,
    ...api,
    ...lifecycle,
  }
}
