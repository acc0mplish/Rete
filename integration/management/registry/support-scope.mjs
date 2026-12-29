import { fail, isDeviceId, isSiteId } from './validation.mjs'

const supportTransports = ['direct', 'relay']

function validatedOperations(operations) {
  if (!Array.isArray(operations)) fail(400, 'invalid-session')
  const unique = new Set()
  for (let index = 0; index < operations.length; index++) {
    const operation = Object.getOwnPropertyDescriptor(operations, index)?.value
    if (!isDeviceId(operation)) fail(400, 'invalid-session')
    unique.add(operation)
  }
  return [...unique].sort()
}

export function createSupportScope({ organizationId, generation, sessions }) {
  if (!isDeviceId(organizationId) || !Number.isSafeInteger(generation) || generation < 1) {
    fail(400, 'invalid-organization')
  }
  const catalog = new Map()
  for (const { id, siteId, hostId, operatorId, userId, transport, grant } of sessions) {
    if (![id, hostId, operatorId, userId, grant?.id].every(isDeviceId) ||
        catalog.has(id) || !isSiteId(siteId) || !supportTransports.includes(transport) ||
        !Number.isSafeInteger(grant.expiresAt) || grant.expiresAt <= 0) {
      fail(400, 'invalid-session')
    }
    catalog.set(id, {
      id, siteId, hostId, operatorId, userId, transport,
      grant: { id: grant.id, expiresAt: grant.expiresAt, operations: validatedOperations(grant.operations) },
    })
  }

  // Principals are trusted identities resolved by the synthetic caller.
  function inOrganization(actor) {
    return actor?.organizationId === organizationId && actor.generation === generation && isDeviceId(actor.id)
  }
  function canRead(actor, session) {
    return inOrganization(actor) && actor.kind === 'operator' && actor.siteIds instanceof Set &&
      actor.siteIds.has(session.siteId)
  }
  function requireOperator(actor, id) {
    const session = catalog.get(id)
    if (!session || !canRead(actor, session) || actor.id !== session.operatorId) fail(404, 'not-found')
    return session
  }
  function requireHost(actor, id) {
    const session = catalog.get(id)
    if (!session || !inOrganization(actor) || actor.kind !== 'host' || actor.id !== session.hostId) {
      fail(404, 'not-found')
    }
    return session
  }
  function list(actor, { siteId, transport } = {}) {
    if (!inOrganization(actor) || actor.kind !== 'operator' || !(actor.siteIds instanceof Set)) {
      fail(404, 'not-found')
    }
    if ((siteId !== undefined && !isSiteId(siteId)) ||
        (transport !== undefined && !supportTransports.includes(transport))) fail(400, 'invalid-query')
    return [...catalog.values()].filter(session => canRead(actor, session) &&
      (siteId === undefined || session.siteId === siteId) &&
      (transport === undefined || session.transport === transport))
  }

  return { sessions: [...catalog.values()], requireOperator, requireHost, list }
}
