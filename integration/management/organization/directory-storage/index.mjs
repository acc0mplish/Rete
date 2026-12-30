import { randomUUID } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { plainRecord, validTime } from '../directory-normalize.mjs'
import { maxAge, readBatch, readCatalog, requireState } from './catalog.mjs'
import { initializeState, readState, transaction, writeState } from './sqlite.mjs'

function fresh(at, now) {
  return at <= now && now - at <= maxAge
}

function restorePrincipals(catalog, state, now, previous = new Map()) {
  const active = new Map()
  for (const account of catalog.accounts) {
    if (account.source === 'local' && account.enabled && fresh(state.createdAt, now)) {
      active.set(account.id, { account, syncedAt: state.createdAt, permissions: account.permissions })
    }
  }
  for (const provider of catalog.providers.values()) {
    const [syncedAt, rows] = state.snapshots[provider.index]
    if (!fresh(syncedAt, now)) continue
    for (const [id, mask] of rows) {
      const { account } = provider.accounts.get(id)
      const permissions = Object.freeze(account.permissions.filter((_, index) => mask & (1 << index)))
      active.set(id, { account, syncedAt, permissions })
    }
  }
  const principals = new Map()
  for (const account of catalog.accounts) {
    const entry = active.get(account.id)
    if (!entry) continue
    const { syncedAt, permissions } = entry
    const prior = previous.get(account.id)
    const unchanged = prior && fresh(prior.syncedAt, now) &&
      prior.permissions.length === permissions.length &&
      permissions.every((permission, index) => permission === prior.permissions[index])
    principals.set(account.id, Object.freeze({
      ...account, syncedAt, permissions, revision: unchanged ? prior.revision : randomUUID(),
    }))
  }
  return principals
}

export function openStoredDirectory(db, options, controls = {}) {
  requireState(plainRecord(controls) &&
    Object.keys(controls).every(key => key === 'initialize' || key === 'minimumGeneration'))
  const { initialize = false, minimumGeneration = 0 } = controls
  requireState(db instanceof DatabaseSync && typeof initialize === 'boolean' &&
    Number.isSafeInteger(minimumGeneration) && minimumGeneration >= 0 &&
    (!initialize || minimumGeneration === 0))
  const catalog = readCatalog(options)
  const clock = catalog.clock
  let lastObserved = 0
  let clockFailed = false
  let superseded = false

  function observeClock(floor) {
    requireState(!clockFailed)
    const now = clock()
    if (!validTime(now) || now < floor || now < lastObserved) {
      clockFailed = true
      requireState(false)
    }
    lastObserved = now
    return now
  }

  let { state, principals } = transaction(db, () => {
    const expectedSeal = initialize ? initializeState(db, catalog, observeClock(0)) : null
    const saved = readState(db, catalog, minimumGeneration)
    requireState(!initialize || saved.seal === expectedSeal)
    const now = initialize ? lastObserved : observeClock(saved.observedAt)
    const state = advanceClock(saved, now)
    return { state, principals: restorePrincipals(catalog, state, now) }
  })

  function advanceClock(saved, now) {
    if (now === saved.observedAt) return saved
    const next = { ...saved, observedAt: now }
    const seal = writeState(db, catalog, saved, next)
    const verified = readState(db, catalog, minimumGeneration)
    requireState(verified.seal === seal)
    return verified
  }

  function access(syncing, operation) {
    requireState(!superseded)
    return transaction(db, () => {
      let saved
      try {
        saved = readState(db, catalog, minimumGeneration)
        requireState(saved.authority === state.authority && saved.observedAt >= state.observedAt)
      } catch (error) {
        superseded = true
        throw error
      }
      const now = observeClock(saved.observedAt)
      if (!syncing) advanceClock(saved, now)
      return operation(saved, now)
    })
  }

  function sync(batch, source) {
    const committed = access(true, (saved, now) => {
      requireState(saved.generation < Number.MAX_SAFE_INTEGER)
      const { index, snapshot } = readBatch(catalog, saved.snapshots, batch, source, now)
      const snapshots = saved.snapshots.slice()
      snapshots[index] = snapshot
      const next = {
        generation: saved.generation + 1, createdAt: saved.createdAt, observedAt: now, snapshots,
      }
      const seal = writeState(db, catalog, saved, next)
      const state = readState(db, catalog, minimumGeneration)
      requireState(state.seal === seal)
      return { state, principals: restorePrincipals(catalog, state, now, principals) }
    })
    state = committed.state
    principals = committed.principals
  }

  return Object.freeze({
    resolve(identity) {
      return access(false, (_, now) => {
        if (!plainRecord(identity) || !Object.hasOwn(identity, 'issuer') ||
            !Object.hasOwn(identity, 'subject') || (Object.hasOwn(identity, 'organizationId') &&
              identity.organizationId !== catalog.organizationId)) return null
        const account = catalog.bindings.get(identity.issuer)?.get(identity.subject)
        const principal = account && principals.get(account.id)
        return principal && fresh(principal.syncedAt, now) ? principal : null
      })
    },
    list: () => access(false, (_, now) => Object.freeze(
      [...principals.values()].filter(principal => fresh(principal.syncedAt, now)))),
    syncOidc: batch => sync(batch, 'oidc'),
    syncLdap: batch => sync(batch, 'ldap'),
    generation: () => access(false, saved => saved.generation),
  })
}
