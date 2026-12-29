import { actorHash, isOperationId } from './receipts.mjs'
import { createRelayAlertStore, createRelayReadAudit, currentRelayDevice } from './relay-alert-store.mjs'
import { fail } from './validation.mjs'

const windowMs = 300_000

function validPool(pool) {
  return Number.isSafeInteger(pool) && pool >= 1 && pool <= 65535
}

function validStatus(status) {
  return status === 'failed' || status === 'ok'
}

function validObservation(value) {
  return value !== null && typeof value === 'object' &&
    [Object.prototype, null].includes(Object.getPrototypeOf(value)) &&
    Reflect.ownKeys(value).length === 2 && Object.hasOwn(value, 'pool') &&
    Object.hasOwn(value, 'status') && validPool(value.pool) && validStatus(value.status)
}

function observationTime(sample, saved, pool) {
  const timestamp = sample.received_at
  const time = typeof timestamp === 'string' ? Date.parse(timestamp) : NaN
  if (!Number.isSafeInteger(sample.sequence) || sample.sequence < 1 ||
      sample.sequence !== saved.sequence || timestamp !== saved.received_at ||
      !Number.isFinite(time) || new Date(time).toISOString() !== timestamp ||
      !validPool(pool) || sample.pool !== pool || !validStatus(sample.status)) {
    fail(503, 'unavailable')
  }
  return time
}

export function createRelayAlerts({ db, organizationId, scope, transact, devices, readScopedDevices, checkActiveBinding }) {
  const { find, remove, save } = createRelayAlertStore(db, devices, transact)
  const audit = createRelayReadAudit(db, organizationId)

  function write(saved, body, receivedAt) {
    const { binding } = saved
    if (!isOperationId(binding)) fail(503, 'unavailable')
    if (!Object.hasOwn(body, 'relayObservation')) {
      remove.run(binding)
      return () => {
        if (find.get(binding)) fail(503, 'unavailable')
      }
    }
    const observation = body.relayObservation
    if (!validObservation(observation) ||
        currentRelayDevice(devices, saved)?.relayPool !== observation.pool) fail(400, 'invalid-report')
    const { pool, status } = observation
    const { sequence } = body
    if (save.run(binding, sequence, receivedAt, pool, status).changes !== 1) fail(503, 'unavailable')
    return () => {
      const row = find.get(binding)
      if (row?.sequence !== sequence || row.received_at !== receivedAt ||
          row.pool !== pool || row.status !== status) fail(503, 'unavailable')
    }
  }

  function read(member, params) {
    const access = scope(member)
    if (!access.admin) fail(403, 'forbidden')
    if (!(params instanceof URLSearchParams) || params.size !== 0) fail(400, 'invalid-query')

    try {
      return transact(() => {
        const now = Date.now()
        const asOf = new Date(now).toISOString()
        const groups = new Map()
        for (const saved of readScopedDevices(access.allowed)) {
          if (saved.report_suspended === 1 || !access.allowed.has(saved.site)) continue
          const pool = currentRelayDevice(devices, saved)?.relayPool
          const sample = find.get(saved.binding)
          if (!sample) continue
          if (!isOperationId(saved.binding) ||
              (saved.report_suspended !== 0 && saved.report_suspended !== null)) fail(503, 'unavailable')
          checkActiveBinding(saved)
          const time = observationTime(sample, saved, pool)
          if (sample.status !== 'failed' || time <= now - windowMs || time > now) continue
          const group = groups.get(pool) ?? { pool, affected: 0, lastAt: sample.received_at }
          group.affected++
          if (sample.received_at > group.lastAt) group.lastAt = sample.received_at
          groups.set(pool, group)
        }
        const items = [...groups.values()].sort((left, right) => left.pool - right.pool)
        audit(actorHash(access.configured), asOf, items.length)
        return { scopeRevision: access.revision, asOf, items }
      })
    } catch (error) {
      if (error.status) throw error
      fail(503, 'unavailable')
    }
  }

  return { write, read }
}
