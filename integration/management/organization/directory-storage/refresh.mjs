import { performance } from 'node:perf_hooks'
import { isDeviceId } from '../../registry/validation.mjs'
import { exactRecord, fixtureArray, nonempty, validTime } from '../directory-normalize.mjs'
import { maxAge, requireState } from './catalog.mjs'

const intervalMs = 60_000
const maxTimerMs = 2_147_483_647

export function createDirectoryRefresh(options) {
  const fields = ['directory', 'organizationId', 'providers', 'clock']
  requireState(exactRecord(options, fields) || exactRecord(options, [...fields, 'timeoutMs']))
  const { directory, organizationId, providers, clock, timeoutMs = 5000 } = options
  requireState(isDeviceId(organizationId) && typeof clock === 'function' &&
    Number.isSafeInteger(timeoutMs) && timeoutMs > 0 && timeoutMs <= maxTimerMs)
  const syncOidc = directory?.syncOidc
  const syncLdap = directory?.syncLdap
  requireState(typeof syncOidc === 'function' && typeof syncLdap === 'function')

  const issuers = new Set()
  const states = fixtureArray(providers).map(provider => {
    requireState(exactRecord(provider, ['issuer', 'source', 'read']))
    const { issuer, source, read } = provider
    requireState(nonempty(issuer) && !issuers.has(issuer) && typeof read === 'function' &&
      (source === 'oidc' || source === 'ldap'))
    issuers.add(issuer)
    return {
      issuer, read, field: source === 'oidc' ? 'records' : 'entries',
      sync: source === 'oidc' ? syncOidc : syncLdap,
      lastAttempt: null, active: null,
    }
  })

  let closed = false
  let lastObserved = 0
  let clockFailed = false

  function observeClock() {
    requireState(!clockFailed)
    try {
      const now = clock()
      requireState(validTime(now) && now >= lastObserved)
      lastObserved = now
      return now
    } catch {
      clockFailed = true
      requireState(false)
    }
  }

  async function attempt(state, now) {
    if (closed || state.active ||
        (state.lastAttempt !== null && now - state.lastAttempt < intervalMs)) return 'deferred'

    const controller = new AbortController()
    const { signal } = controller
    const deadline = performance.now() + timeoutMs
    state.active = controller
    state.lastAttempt = now

    const cancelled = new Promise(resolve => {
      signal.addEventListener('abort', () => resolve(undefined), { once: true })
    })
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    try {
      const { issuer, field, read, sync } = state
      const response = Promise.resolve().then(() => {
        if (!signal.aborted) return read(signal)
      })
      const batch = await Promise.race([response, cancelled])
      if (signal.aborted ||
          !exactRecord(batch, ['organizationId', 'issuer', 'at', field])) return 'unavailable'
      const snapshot = { ...batch }
      const current = observeClock()
      if (performance.now() >= deadline) controller.abort()
      if (closed || signal.aborted || snapshot.organizationId !== organizationId ||
          snapshot.issuer !== issuer || !validTime(snapshot.at) ||
          snapshot.at > current || current - snapshot.at > maxAge) return 'unavailable'

      sync.call(directory, snapshot)
      return 'applied'
    } catch {
      return 'unavailable'
    } finally {
      clearTimeout(timer)
      state.active = null
    }
  }

  return Object.freeze({
    async tick() {
      if (closed || states.every(state => state.active)) {
        return Object.freeze(states.map(() => 'deferred'))
      }
      let now
      try {
        now = observeClock()
      } catch {
        return Object.freeze(states.map(state => closed || state.active ? 'deferred' : 'unavailable'))
      }
      return Object.freeze(await Promise.all(states.map(state => attempt(state, now))))
    },
    close() {
      if (closed) return
      closed = true
      for (const state of states) state.active?.abort()
    },
  })
}
