import { projectAddressBook } from './address-book-projection.mjs'
import { targetFields } from './address-book-history.mjs'
import { isOperationId } from './receipts.mjs'
import { fail } from './validation.mjs'

export const unavailable = () => fail(404, 'not-found')
export const invalid = () => fail(400, 'invalid-query')
export const conflict = () => fail(409, 'stale-address-book')
export const sameTarget = (row, target) => target && targetFields.every(field => row[field] === target[field])
const operations = ['read', 'edit', 'reshare']

export function delegationInput(request) {
  if (request.action === 'revoke') {
    if (!isOperationId(request.grantId)) invalid()
    return { grantId: request.grantId }
  }
  const { recipientId, recipientRevision, teamId, expiresAt, rights, parentId = null } = request
  if (![recipientId, recipientRevision, teamId].every(value => typeof value === 'string' && value.length) ||
      !Number.isSafeInteger(expiresAt) || !Array.isArray(rights) || !rights.includes('read') ||
      !rights.every(right => operations.includes(right)) || new Set(rights).size !== rights.length ||
      (request.action === 'grant' ? parentId !== null : !isOperationId(parentId))) invalid()
  return { recipientId, recipientRevision, teamId, expiresAt, rights: operations.filter(right => rights.includes(right)), parentId }
}

export function authorizeDelegation(context, principal, snapshot, row, access, request, input) {
  const find = id => snapshot.grants.filter(grant => grant.organizationId === snapshot.organizationId && grant.id === id)
  if (request.action === 'revoke') {
    const [grant, duplicate] = find(input.grantId)
    if (!grant || duplicate || !sameTarget(row, grant.target) || grant.authorityEpoch !== snapshot.authorityEpoch ||
        (!access.admin && (grant.issuerId !== access.configured.id || grant.issuerRevision !== access.revision))) unavailable()
    return grant
  }

  const { recipientId, recipientRevision, teamId, expiresAt, parentId, rights } = input
  const member = context.members.get(recipientId)
  let recipient
  try {
    recipient = member && context.scope(member)
  } catch (error) {
    if (error.status !== 401 && error.status !== 403) throw error
  }
  if (recipient?.revision !== recipientRevision || !recipient.allowed.has(row.siteId) ||
      !snapshot.memberTeams.teamIds.has(teamId) || !row.teamIds.includes(teamId) ||
      !snapshot.memberTeams.membership.get(recipientId)?.includes(teamId) ||
      snapshot.now >= expiresAt || expiresAt > row.retainUntil) unavailable()
  if (request.action === 'grant') {
    if (!access.admin) unavailable()
    return
  }

  const [parent, duplicate] = find(parentId)
  if (!parent || duplicate) unavailable()
  // Hide other candidate leaves for this issuer while retaining the selected chain's ancestors.
  // Ancestors may also address this issuer. The projected candidate must still be the selected leaf.
  if (parent.recipientId !== access.configured.id || parent.recipientRevision !== access.revision ||
      parent.teamId !== teamId || !Array.isArray(parent.rights) || !parent.rights.includes('reshare') ||
      !rights.every(right => parent.rights.includes(right)) || expiresAt > parent.expiresAt) unavailable()
  const chain = []
  const seen = new Set()
  let grant = parent
  while (grant) {
    if (seen.has(grant.id)) unavailable()
    seen.add(grant.id)
    chain.push(grant)
    if (grant.parentId === null) break
    const matches = find(grant.parentId)
    if (matches.length !== 1) unavailable()
    grant = matches[0]
  }
  if (chain.slice(1).some(ancestor => ancestor.recipientId === access.configured.id) ||
      !projectAddressBook(context, principal, { ...snapshot, grants: chain }, {
        ...input, target: request.target, operation: 'reshare', scopeRevision: access.revision,
        editVersion: row.editVersion,
      })) unavailable()
}
