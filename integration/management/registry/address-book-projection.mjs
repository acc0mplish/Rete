import { isOperationId } from './receipts.mjs'
import { isDeviceId, isSiteId } from './validation.mjs'

const operations = ['read', 'edit', 'reshare']
const revision = value => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value)
const epoch = value => Number.isSafeInteger(value) && value > 0

export function memberCoversSite(siteIds, siteId) {
  return siteIds === null || siteIds.includes(siteId)
}

function deviceKey(target) {
  if (!target || !isDeviceId(target.relayId) || !isDeviceId(target.code) || !isOperationId(target.binding) ||
      !isSiteId(target.siteId) || !epoch(target.generation) || !epoch(target.scopeEpoch) ||
      !(target.groupId === null || revision(target.groupId))) return null
  return JSON.stringify([
    target.relayId, target.code, target.binding, target.siteId, target.groupId, target.generation, target.scopeEpoch,
  ])
}

function uniqueIndex(rows, key) {
  const indexed = new Map()
  for (const row of rows) {
    const id = key(row)
    if (id !== null) indexed.set(id, indexed.has(id) ? null : row)
  }
  return indexed
}

function currentDevice(row, now) {
  return row?.state === 'active' && Number.isSafeInteger(row.retainUntil) && now < row.retainUntil &&
    Array.isArray(row.teamIds) && revision(row.editVersion)
}

function currentGrant(grant, row, targetKey, snapshot) {
  return grant?.organizationId === snapshot.organizationId && grant.authorityEpoch === snapshot.authorityEpoch &&
    grant.state === 'active' && !snapshot.revoked.has(grant.id) && deviceKey(grant.target) === targetKey &&
    snapshot.memberTeams.teamIds.has(grant.teamId) && row.teamIds.includes(grant.teamId) &&
    Number.isSafeInteger(grant.startsAt) && Number.isSafeInteger(grant.expiresAt) &&
    grant.startsAt <= snapshot.now && snapshot.now < grant.expiresAt &&
    Array.isArray(grant.rights) && grant.rights.includes('read') &&
    grant.rights.every(right => operations.includes(right))
}

function memberAccess(scope, member) {
  try {
    return member ? scope(member) : null
  } catch (error) {
    if (error.status === 401 || error.status === 403) return null
    throw error
  }
}

// Call inside the same synchronous transaction as the trusted snapshot read.
export function projectAddressBook({ organizationId, scope, members }, principal, snapshot, query = {}) {
  const direct = Object.hasOwn(query, 'target')
  const denied = direct ? null : []
  const access = memberAccess(scope, principal)
  const { operation = 'read', target } = query
  if (!access || access.revision !== query.scopeRevision || organizationId !== snapshot.organizationId ||
      !epoch(snapshot.authorityEpoch) || !Number.isSafeInteger(snapshot.now) ||
      !operations.includes(operation) || (!direct && operation !== 'read')) return denied
  const requested = direct ? deviceKey(target) : null
  if (direct && requested === null) return denied
  const devices = snapshot.devices.filter(row => row.organizationId === organizationId)
  const rows = uniqueIndex(devices, deviceKey)
  const relayCodes = uniqueIndex(devices, row => JSON.stringify([row.relayId, row.code]))
  const grants = uniqueIndex(snapshot.grants.filter(grant => grant.organizationId === organizationId),
    grant => isOperationId(grant.id) ? grant.id : null)
  const { membership } = snapshot.memberTeams

  function eligible(memberId, expectedRevision, row) {
    const current = memberAccess(scope, members.get(memberId))
    return current?.revision === expectedRevision && current?.allowed.has(row.siteId) ? current : null
  }

  function validChain(leaf, row, key) {
    const seen = new Set()
    let grant = leaf
    while (grant) {
      if (seen.has(grant.id) || !currentGrant(grant, row, key, snapshot)) return false
      seen.add(grant.id)
      const issuer = eligible(grant.issuerId, grant.issuerRevision, row)
      const recipient = eligible(grant.recipientId, grant.recipientRevision, row)
      if (!issuer || !recipient || !membership.get(grant.recipientId)?.includes(grant.teamId)) return false
      if (grant.parentId === null) return issuer.admin
      const parent = grants.get(grant.parentId)
      if (!parent || parent.recipientId !== grant.issuerId || parent.teamId !== grant.teamId ||
          !Array.isArray(parent.rights) || !parent.rights.includes('reshare') ||
          !grant.rights.every(right => parent.rights.includes(right)) ||
          !(grant.startsAt >= parent.startsAt && grant.expiresAt <= parent.expiresAt)) return false
      grant = parent
    }
    return false
  }

  const rightsByDevice = new Map()
  for (const grant of grants.values()) {
    if (grant?.recipientId !== access.configured.id || grant.recipientRevision !== access.revision) continue
    const key = deviceKey(grant.target)
    if (direct && key !== requested) continue
    const row = rows.get(key)
    if (!currentDevice(row, snapshot.now) || relayCodes.get(JSON.stringify([row.relayId, row.code])) !== row ||
        !validChain(grant, row, key)) continue
    const rights = rightsByDevice.get(key) ?? new Set()
    // A single chain must support a reshare and every right being passed on.
    if (operation === 'reshare' && (!Array.isArray(query.rights) || !query.rights.includes('read') ||
        !query.rights.every(right => grant.rights.includes(right)) || grant.teamId !== query.teamId ||
        !Number.isSafeInteger(query.expiresAt) || query.expiresAt <= snapshot.now ||
        query.expiresAt > Math.min(grant.expiresAt, row.retainUntil) ||
        !eligible(query.recipientId, query.recipientRevision, row) ||
        !membership.get(query.recipientId)?.includes(grant.teamId))) continue
    for (const right of grant.rights) rights.add(right)
    rightsByDevice.set(key, rights)
  }

  const items = []
  for (const [key, rights] of rightsByDevice) {
    if (!rights.has(operation)) continue
    const row = rows.get(key)
    const { relayId, code, binding, siteId, groupId, generation, scopeEpoch, alias, editVersion } = row
    if (operation !== 'read' && query.editVersion !== editVersion) continue
    items.push({
      relayId, code, binding, siteId, groupId, generation, scopeEpoch, alias,
      rights: operations.filter(right => rights.has(right)),
      ...(rights.has('edit') || rights.has('reshare') ? { editVersion } : {}),
    })
  }
  return direct ? items[0] ?? null : items
}
