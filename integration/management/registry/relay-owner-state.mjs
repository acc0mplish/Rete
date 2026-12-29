import { ownerDigest } from './relay-owner-ledger.mjs'
import { unavailable } from './relay-incident-state.mjs'
import { actorHash } from './receipts.mjs'
import { isDeviceId } from './validation.mjs'

export function currentRelayOwner(members, id) {
  if (!isDeviceId(id) || id.trim() !== id) return null
  const member = members.get(id)
  if (member?.id !== id || member.role !== 'admin' ||
      typeof member.issuer !== 'string' || member.issuer.length === 0 ||
      typeof member.subject !== 'string' || member.subject.length === 0) return null
  return actorHash(member)
}

export function relayOwnerEntries(organizationId, group, state) {
  return group.devices.map(({ episode }) => episode).sort().map(episode => {
    const row = state.get(episode)
    if (!row) return [episode, 0, null, null]
    const [, organization, pool, generation, id, hash] = row
    if (organization !== organizationId || pool !== group.pool) unavailable()
    return [episode, generation, id, hash]
  })
}

export function relayOwnerView(organizationId, scopeRevision, group, entries, members) {
  const counts = new Map()
  let unassigned = 0
  let orphaned = 0
  const effective = entries.map(entry => {
    const [, , id, hash] = entry
    if (id === null) {
      unassigned++
      return [...entry, false]
    }
    const current = currentRelayOwner(members, id) === hash
    if (current) counts.set(id, (counts.get(id) ?? 0) + 1)
    else orphaned++
    return [...entry, current]
  })
  const { pool, revision, affected } = group
  const assignmentRevision = ownerDigest([organizationId, pool, effective])
  const owners = [...counts.keys()].sort().map(id => ({ id, count: counts.get(id) }))
  return { scopeRevision, pool, revision, assignmentRevision, affected, unassigned, orphaned, owners }
}

export function nextRelayOwnerEntries(entries, ownerId, ownerHash) {
  return entries.map(entry => {
    const [episode, generation, id, hash] = entry
    if (id === ownerId && hash === ownerHash) return entry
    if (!Number.isSafeInteger(generation + 1)) unavailable()
    return [episode, generation + 1, ownerId, ownerHash]
  })
}
