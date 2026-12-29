import { createHash } from 'node:crypto'
import { actorHash } from './receipts.mjs'

export const relayCode = ({ relayId, code }) => JSON.stringify([relayId, code])
export const targetFields = ['relayId', 'code', 'binding', 'siteId', 'groupId', 'generation', 'scopeEpoch']

const digest = values => createHash('sha256').update(JSON.stringify(values)).digest('hex')
const lifecycle = row => digest([row.organizationId, row.relayId, row.code, row.binding, row.generation])
const deletion = row => digest([...targetFields.map(field => row[field]), row.editVersion,
  row.deletedAt, row.recoverUntil, row.retainUntil])

export function latestTransitions(events, organizationId) {
  const latest = new Map()
  for (const event of events) {
    if (event.organizationId === organizationId) latest.set(event.lifecycle, event)
  }
  return row => latest.get(lifecycle(row))
}

export function matchesDeletion(event, row) {
  return event?.action === 'delete' && event.at === row.deletedAt &&
    event.siteId === row.siteId && event.scopeEpoch === row.scopeEpoch && event.deletion === deletion(row)
}

export function retireAddressBookGrants(snapshot, row) {
  const key = relayCode(row)
  snapshot.grants = snapshot.grants.filter(grant => {
    if (grant.organizationId !== row.organizationId || !grant.target || relayCode(grant.target) !== key) return true
    snapshot.revoked.add(grant.id)
    return false
  })
}

export function addressBookEvent(access, action, row, now, previousSite = row.siteId) {
  return {
    organizationId: row.organizationId, actorHash: actorHash(access.configured),
    action, at: now, previousSite, siteId: row.siteId, scopeEpoch: row.scopeEpoch,
    lifecycle: lifecycle(row), ...(action === 'delete' ? { deletion: deletion(row) } : {}),
  }
}

export function scopedAddressBookHistory(events, organizationId, allowed) {
  return events.filter(event => event.organizationId === organizationId &&
    allowed.has(event.previousSite) && allowed.has(event.siteId))
    .map(({ lifecycle, deletion, ...visible }) => visible)
}
