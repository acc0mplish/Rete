import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { relayCode, targetFields } from './address-book-history.mjs'
import { actorHash } from './receipts.mjs'
import { fail, isSiteId } from './validation.mjs'

export const isMoveVersion = value => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value)
export const validGroup = group => group === null || isMoveVersion(group)
const unavailable = () => fail(404, 'not-found')
const conflict = () => fail(409, 'stale-address-book')
const validPolicy = value => typeof value === 'string' && value.length > 0 && value.length <= 128

export function createMoveProof(readMoveDestination) {
  const key = randomBytes(32)

  return function inspect(snapshot, row, access, request, recheckAccess, preview) {
    const requested = request.destination
    if (!requested || !isSiteId(requested.siteId) || !Object.hasOwn(requested, 'groupId') ||
        !validGroup(requested.groupId)) fail(400, 'invalid-query')
    const destination = Object.freeze({ siteId: requested.siteId, groupId: requested.groupId })
    if (!access.allowed.has(destination.siteId) || typeof readMoveDestination !== 'function') unavailable()
    const { organizationId, authorityEpoch } = snapshot
    if (!Number.isSafeInteger(authorityEpoch) || authorityEpoch <= 0) unavailable()

    const source = Object.freeze({
      ...Object.fromEntries(targetFields.map(field => [field, row[field]])),
      editVersion: row.editVersion,
    })
    const actor = actorHash(access.configured)
    const revision = access.revision
    const proof = readMoveDestination(Object.freeze({ organizationId, authorityEpoch, source, destination }))
    if (!proof || proof.organizationId !== organizationId || proof.authorityEpoch !== authorityEpoch ||
        !Object.keys(source).every(field => proof.source?.[field] === source[field]) ||
        proof.destination?.siteId !== destination.siteId || proof.destination?.groupId !== destination.groupId ||
        !Object.hasOwn(proof.destination, 'groupId') || !isMoveVersion(proof.version) || proof.allowed !== true ||
        !validPolicy(proof.sourcePolicy) || !validPolicy(proof.destinationPolicy)) unavailable()

    const current = recheckAccess()
    if (actorHash(current.configured) !== actor || current.revision !== revision) conflict()
    if (!current.allowed.has(source.siteId) || !current.allowed.has(destination.siteId)) unavailable()

    const policy = { before: proof.sourcePolicy, after: proof.destinationPolicy }
    const grantIds = snapshot.grants.filter(grant => grant.organizationId === organizationId &&
      grant.target && relayCode(grant.target) === relayCode(source)).map(grant => grant.id).sort()
    const teams = [...row.teamIds].sort()
    const accessImpact = {
      retiredGrantCount: grantIds.length, detachedTeamCount: teams.length,
      grantsCreated: 0, priorShortcutsInvalidated: true,
    }
    const token = createHmac('sha256', key).update(JSON.stringify([
      actor, revision, organizationId, authorityEpoch, source, destination, proof.version, policy, grantIds, teams,
    ])).digest('hex')
    if (preview) return { destination, policy, accessImpact, previewToken: token }
    if (!isMoveVersion(request.previewToken) ||
        !timingSafeEqual(Buffer.from(request.previewToken, 'hex'), Buffer.from(token, 'hex'))) conflict()
    return destination
  }
}
