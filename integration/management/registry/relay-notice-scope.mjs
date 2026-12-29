import { createHash } from 'node:crypto'
import { isOperationId } from './receipts.mjs'
import { timestamp, unavailable, validPool } from './relay-incident-state.mjs'
import { isDeviceId, isSiteId } from './validation.mjs'

const states = new Set(['failed', 'confirming', 'unknown', 'outage', 'suspended'])

export function collectRelayNotices({ access, now, acknowledged, readScopedDevices, checkActiveBinding, incidents }) {
  const groups = new Map()
  const devices = new Set()
  const episodes = new Set()
  for (const saved of readScopedDevices(access.allowed)) {
    const { id, generation, site: siteId } = saved
    if (!access.allowed.has(siteId)) continue
    if (!isDeviceId(id) || !isSiteId(siteId) || !Number.isSafeInteger(generation) ||
        generation < 1 || devices.has(id)) unavailable()
    devices.add(id)
    checkActiveBinding(saved)
    const incident = incidents.project(saved, now)
    const episode = incidents.episode(saved)
    if (incident === null) {
      if (episode !== null) unavailable()
      continue
    }
    const { pool, state, lastFailureAt } = incident
    if (!isOperationId(episode) || episodes.has(episode) || !validPool(pool) ||
        !states.has(state) || timestamp(lastFailureAt) > now) unavailable()
    episodes.add(episode)
    const ackPool = acknowledged?.get(episode)
    if (ackPool !== undefined && ackPool !== pool) unavailable()
    const group = groups.get(pool) ?? { pool, devices: [], unread: 0, lastFailureAt }
    group.devices.push({ episode, item: { id, generation, siteId, state, lastFailureAt, acknowledged: ackPool !== undefined } })
    if (ackPool === undefined) group.unread++
    if (lastFailureAt > group.lastFailureAt) group.lastFailureAt = lastFailureAt
    groups.set(pool, group)
  }
  for (const group of groups.values()) {
    const ids = group.devices.map(({ episode }) => episode).sort()
    group.revision = createHash('sha256').update(JSON.stringify([group.pool, ids])).digest('hex')
    group.affected = group.devices.length
  }
  return groups
}
